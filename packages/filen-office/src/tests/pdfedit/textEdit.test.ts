import { describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { layoutTextOverlay } from "../../core/pdfedit/textLayout"
import {
	applyAddText,
	applyTextEdit,
	fitTextEdit,
	hitTestText,
	narrowTarget,
	newTextFrame,
	prepareTextEdit,
	previewTextEdit,
	type TextEditTarget,
	type TextFitOutcome
} from "../../dom/pdfedit/textEdit"
import { allChars, readStext } from "../../dom/pdfedit/textEdit/stext"
import { targetOf } from "../../dom/pdfedit/textEdit/target"
import { matchPdfFont } from "../../core/pdfedit/fontMatch"
import { isTagged } from "../../dom/pdfedit/formState"
import { nodeFontAssets } from "../sheetPdfFixtures"
import { budget } from "../timing"
import {
	LATIN_CONTENT,
	LINE,
	SECOND,
	arimoCodes,
	fontsOf,
	makeDocument,
	pageChars,
	pageString,
	pdfjsRuns,
	reopen,
	save
} from "./textEditFixtures"

const TIMEOUT = budget(30_000)

// The baseline of LINE in display space (842 - 722) and of SECOND.
const LINE_Y = 120
const SECOND_Y = 150

function target(document: mupdf.PDFDocument, point: readonly [number, number], unit: "block" | "line" = "line"): TextEditTarget {
	const page = document.loadPage(0)
	const hit = hitTestText(page, point, { unit })

	page.destroy()

	if (hit.kind !== "target") throw new Error(`No target: ${hit.kind}`)

	return hit.target
}

// The whole of the page's first block, also where its lines stand side by side: no hit gives that, it is for
// fitTextEdit alone.
function firstBlock(document: mupdf.PDFDocument): TextEditTarget {
	const page = document.loadPage(0)
	const stext = readStext(page)
	const bounds = page.getBounds()
	const hit = targetOf(stext, stext.blocks[0]?.lines ?? [], bounds[2], bounds[3])

	page.destroy()

	if (hit.kind !== "target") throw new Error(`No target: ${hit.kind}`)

	return hit.target
}

function word(base: TextEditTarget, text: string): TextEditTarget {
	const start = base.text.indexOf(text)
	const narrowed = narrowTarget(base, start, start + text.length)

	if (narrowed === null) throw new Error(`No ${text} in ${base.text}`)

	return narrowed
}

async function overlayFor(edit: TextEditTarget, text: string, language?: string): Promise<Uint8Array> {
	const overlay = await layoutTextOverlay({
		pageWidth: edit.pageWidth,
		pageHeight: edit.pageHeight,
		frame: edit.frame,
		style: { font: edit.font, size: edit.size, color: edit.color, ...(language === undefined ? {} : { language }) },
		text,
		assets: nodeFontAssets
	})

	expect(overlay.missing).toBe(0)

	return overlay.bytes
}

// One journal operation as the command layer runs it.
function inOperation<T extends { status: string }>(document: mupdf.PDFDocument, run: () => T): T {
	document.beginOperation("Edit text")

	const result = run()

	if (result.status === "applied") document.endOperation()
	else document.abandonOperation()

	return result
}

function near(chars: ReturnType<typeof pageChars>, c: string, x: number, y: number): boolean {
	return chars.some(char => char.c === c && Math.abs(char.x - x) < 0.05 && Math.abs(char.y - y) < 0.05)
}

// Lines of Helvetica 11 from (72, 722) down, all but the last spaced out to `width`.
function justified(lines: readonly string[], width: number): string {
	const font = new mupdf.Font("Helvetica")
	const widthOf = (text: string): number =>
		Array.from(text).reduce((sum, char) => sum + font.advanceGlyph(font.encodeCharacter(char.codePointAt(0) ?? 0), 0) * 11, 0)
	const rows = lines.map((line, index) => {
		const space = index === lines.length - 1 ? 0 : (width - widthOf(line)) / (line.split(" ").length - 1)

		return `${space.toFixed(3)} Tw 1 0 0 1 72 ${String(722 - index * 13)} Tm (${line}) Tj`
	})

	return `BT /F1 11 Tf ${rows.join(" ")} ET`
}

const LEASE = [
	"Mietsache waehrend der gesamten Mietdauer pfleglich zu",
	"behandeln und dem Vermieter jeden Schaden unverzueglich",
	"schriftlich anzuzeigen. Der Vermieter ist fuer die",
	"Instandhaltung des Daches, der Aussenwaende und der",
	"Versorgungsleitungen verantwortlich, soweit nichts anderes",
	"vereinbart wurde."
]

// Set at 230, the gaps of several of its lines are above each other.
const REPAIRS = [
	"Der Vermieter verpflichtet sich, die Wohnung in",
	"einem vertragsgemaessen Zustand zu",
	"uebergeben und waehrend der gesamten",
	"Mietdauer zu erhalten. Schoenheitsreparaturen",
	"uebernimmt der Mieter nach Ablauf",
	"angemessener Fristen auf eigene Kosten."
]

describe("hit-testing text", () => {
	it("reads a line's text, size, colour and matched font", () => {
		const document = makeDocument({ pages: [{ content: `0.8 0 0 rg ${LATIN_CONTENT}` }] })
		const edit = target(document, [100, LINE_Y - 4])

		expect(edit.text).toBe(LINE)
		expect(edit.size).toBeCloseTo(12, 3)
		expect(edit.color).toBe(0xcc0000)
		expect(edit.font).toMatchObject({ family: "arimo", label: "Arimo", bold: false, italic: false, substitute: false })
		expect(edit.frame.origin[0]).toBeCloseTo(72, 1)
		expect(edit.frame.origin[1]).toBeCloseTo(LINE_Y, 1)
		expect(edit.frame.width).toBeNull()
		expect(edit.pageWidth).toBe(595)
		expect(edit.pageHeight).toBe(842)
		document.destroy()
	})

	it("takes a block's lines, joined by line feeds, with the block's width and line spacing", () => {
		const content = "BT /F1 12 Tf 14 TL 72 722 Td (First line of a block) Tj T* (and its second) Tj ET"
		const document = makeDocument({ pages: [{ content }] })
		const edit = target(document, [80, LINE_Y + 10], "block")

		expect(edit.text).toBe("First line of a block\nand its second")
		expect(edit.frame.lineHeight).toBeCloseTo(14, 1)
		expect(edit.frame.width).toBeGreaterThan(100)
		document.destroy()
	})

	it("flags a font that is shown in a substitute", () => {
		const document = makeDocument({ pages: [{ content: "BT /F2 14 Tf 72 722 Td (Garamond text) Tj ET" }] })
		const edit = target(document, [100, LINE_Y - 4])

		expect(edit.fontName).toContain("Garamond")
		expect(edit.font).toMatchObject({ family: "tinos", italic: true, substitute: true, label: "Tinos" })
		document.destroy()
	})

	it("refuses Type 3 glyphs and vertical writing, and glyphs drawn as outlines", () => {
		const content = [
			"BT /F3 20 Tf 72 600 Td (AAA) Tj ET",
			`BT /F4 20 Tf 300 700 Td ${arimoCodes("Vert")} Tj ET`,
			"0 g 72 400 m 80 430 l 88 400 l h f 90 400 m 98 430 l 106 400 l h f"
		].join(" ")
		const document = makeDocument({ pages: [{ content }] })
		const page = document.loadPage(0)

		expect(hitTestText(page, [80, 842 - 605])).toEqual({ kind: "refused", reason: "cantEdit" })
		const vertical = pageChars(document, 0).find(char => char.c === "V")

		expect(vertical).toBeDefined()
		expect(
			hitTestText(page, [
				((vertical?.quad[0] ?? 0) + (vertical?.quad[6] ?? 0)) / 2,
				((vertical?.quad[1] ?? 0) + (vertical?.quad[7] ?? 0)) / 2
			])
		).toEqual({
			kind: "refused",
			reason: "cantEdit"
		})
		expect(hitTestText(page, [80, 842 - 410])).toEqual({ kind: "refused", reason: "cantEdit" })
		expect(hitTestText(page, [400, 500])).toEqual({ kind: "none" })
		page.destroy()
		document.destroy()
	})

	it("refuses a baseline that bends", () => {
		const glyphs = [..."Curved"]
			.map((char, index) => `1 0 0 1 ${String(72 + index * 9)} ${String(722 + index * index * 1.5)} Tm (${char}) Tj`)
			.join(" ")
		const document = makeDocument({ pages: [{ content: `BT /F1 12 Tf ${glyphs} ET` }] })
		const page = document.loadPage(0)

		expect(hitTestText(page, [76, LINE_Y - 4], { unit: "block" })).toEqual({ kind: "refused", reason: "cantEdit" })
		page.destroy()
		document.destroy()
	})

	describe("where text prints over other text", () => {
		const BODY = "BT /F1 12 Tf 14 TL 72 722 Td (First line of the body text on this page) Tj T* [(and its)-700(second)-700(line)] TJ ET"
		const MARK = "0.8 g BT /F1 90 Tf 0.7071 0.7071 -0.7071 0.7071 130 230 Tm (CONFIDENTIAL) Tj ET 0 g"
		const OVER_MARK = "BT /F1 12 Tf 14 TL 250 450 Td (Body text over the mark) Tj T* [(more)-700(of)-700(it)] TJ ET"
		const middle = (char: ReturnType<typeof pageChars>[number] | undefined): readonly [number, number] => {
			if (char === undefined) throw new Error("No such glyph")

			return [(char.quad[0] + char.quad[6]) / 2, (char.quad[1] + char.quad[7]) / 2]
		}

		it.each([
			["under", `${MARK} ${BODY} ${OVER_MARK}`],
			["over", `${BODY} ${OVER_MARK} ${MARK}`]
		])("takes the body text, not a mark drawn %s it", (_name, content) => {
			const document = makeDocument({ pages: [{ content }] })
			const chars = pageChars(document, 0)
			const marks = chars.filter(char => char.size > 80)
			const body = chars.filter(char => char.size < 80 && char.c !== " ")
			// Along and across the mark's baseline, relative to its glyph.
			const isUnderMark = ([x, y]: readonly [number, number]): boolean =>
				marks.some(({ quad: [ulx, uly, urx, ury, llx, lly] }) => {
					const share = (toX: number, toY: number): number =>
						((x - ulx) * (toX - ulx) + (y - uly) * (toY - uly)) / ((toX - ulx) ** 2 + (toY - uly) ** 2)

					return [share(urx, ury), share(llx, lly)].every(part => part > 0 && part < 1)
				})

			expect(body.filter(char => isUnderMark(middle(char))).length).toBeGreaterThan(5)

			for (const unit of ["block", "line"] as const)
				for (const char of body) expect(target(document, middle(char), unit).text).not.toContain("CONFIDENTIAL")

			const under = body.filter(char => isUnderMark(middle(char)))[0]

			expect(target(document, middle(under), "block").text).toBe("Body text over the mark\nmore of it")

			// A gap without a glyph of its own.
			const gap = chars.findIndex(char => char.c === "e" && chars[chars.indexOf(char) + 1]?.c === "o" && char.size < 80)
			const [before, after] = [chars[gap], chars[gap + 1]]

			expect(before?.y).toBeCloseTo(842 - 436, 1)
			expect(target(document, [((before?.quad[2] ?? 0) + (after?.quad[0] ?? 0)) / 2, 842 - 440], "line").text).toBe("more of it")
			document.destroy()
		})

		it("takes the mark for a click on it, and nothing for one on a blank spot of its box", () => {
			const document = makeDocument({ pages: [{ content: `${MARK} ${BODY}` }] })
			const mark = target(document, middle(pageChars(document, 0).find(char => char.c === "F" && char.size > 80)), "block")
			const page = document.loadPage(0)

			expect(mark.text).toBe("CONFIDENTIAL")
			expect(mark.angle).toBeCloseTo(-45, 1)
			for (const unit of ["block", "line"] as const) {
				expect(hitTestText(page, [150, 842 - 600], { unit })).toEqual({ kind: "none" })
				expect(hitTestText(page, [500, 842 - 260], { unit })).toEqual({ kind: "none" })
			}
			page.destroy()
			document.destroy()
		})

		it.each([
			["of no size", "BT /F1 0 Tf 300 300 Td (zero) Tj ET"],
			["of no width", "BT /F1 12 Tf 0 Tz 300 300 Td (zero) Tj ET"],
			["scaled to nothing", "q 0 0 0 0 300 300 cm BT /F1 12 Tf (zero) Tj ET Q"]
		])("never takes text %s", (_name, hidden) => {
			const document = makeDocument({ pages: [{ content: `${BODY} ${hidden}` }] })
			const page = document.loadPage(0)

			for (const unit of ["block", "line"] as const) {
				expect(target(document, [76, LINE_Y - 4], unit).text).toContain("First line")
				expect(hitTestText(page, [400, 300], { unit })).toEqual({ kind: "none" })
			}
			page.destroy()
			document.destroy()
		})

		it("refuses for the text under the point alone", () => {
			// The square Type 3 glyph is larger than the text it stands behind.
			const document = makeDocument({
				pages: [{ content: "BT /F3 60 Tf 72 700 Td (AAAA) Tj ET BT /F1 12 Tf 80 712 Td (Label) Tj ET" }]
			})
			const page = document.loadPage(0)

			expect(target(document, [84, 842 - 716], "block").text).toBe("Label")
			expect(hitTestText(page, [150, 842 - 716])).toEqual({ kind: "refused", reason: "cantEdit" })
			page.destroy()
			document.destroy()
		})
	})

	describe("where lines of a block stand side by side", () => {
		const COLUMNS = [72, 172, 272] as const
		const ROWS = [
			["Name", "Amount", "Date"],
			["Alice", "10.00", "Monday"],
			["Bob", "250.00", "Friday"]
		] as const
		const table = (leading: number): string =>
			`BT /F1 12 Tf ${ROWS.flatMap((row, index) => row.map((cell, column) => `1 0 0 1 ${String(COLUMNS[column])} ${String(722 - index * leading)} Tm (${cell}) Tj`)).join(" ")} ET`

		it.each([14, 18])("takes only the cell under the point, or the nearest one, with rows %d points apart", leading => {
			for (const rotate of [0, 90] as const) {
				const document = makeDocument({ pages: [{ content: table(leading), rotate }] })
				// The page shown turned clockwise.
				const shown = (x: number, y: number): readonly [number, number] => (rotate === 0 ? [x, y] : [842 - y, x])

				for (const [index, row] of ROWS.entries()) {
					for (const [column, cell] of row.entries()) {
						const [x, y] = [COLUMNS[column] ?? 0, LINE_Y + index * leading]

						// On the letters, at the top of the capitals, before the next cell.
						for (const [dx, dy] of [
							[4, -4],
							[4, -8],
							[4, 0],
							[55, -4]
						] as const) {
							if (column === 2 && dx === 55) continue

							const edit = target(document, shown(x + dx, y + dy), "block")

							expect(edit.text).toBe(cell)
							expect(edit.frame.width).toBeNull()
							expect(edit.frame.lineHeight).toBeCloseTo(14.4, 1)
						}

						if (column > 0) expect(target(document, shown(x - 5, y - 4), "block").text).toBe(cell)
					}
				}

				document.destroy()
			}
		})

		it("takes a cell of a table under a title that runs over its columns", () => {
			const title = "1 0 0 1 72 736 Tm (Everything the customer paid until the end of May) Tj"
			const document = makeDocument({ pages: [{ content: table(14).replace("Tf", `Tf ${title}`) }] })

			expect(target(document, [176, LINE_Y + 10], "block").text).toBe("10.00")
			expect(target(document, [176, LINE_Y - 4], "block").text).toBe("Amount")
			expect(target(document, [76, LINE_Y - 18], "block").text).toBe("Everything the customer paid until the end of May")
			document.destroy()

			const total = "BT /F1 12 Tf 14 TL 72 722 Td (Everything paid until the end of May) Tj T* (Total) Tj 130 0 Td (99.00) Tj ET"
			const row = makeDocument({ pages: [{ content: total }] })

			expect(target(row, [204, LINE_Y + 10], "block").text).toBe("99.00")
			row.destroy()
		})

		const LINES = [
			"The parties agreed on the terms below, which hold for",
			"the whole time that the contract runs and end with it",
			"on the last day of the year unless both of them agree",
			"to go on with it for another year from that day on"
		]

		interface Layout {
			readonly name: string
			readonly lines: readonly string[]
			readonly rows: readonly (readonly (readonly [number, string])[])[]
		}
		// [x, text] of each cell.
		const LAYOUTS: readonly Layout[] = [
			{
				name: "a list under a paragraph",
				lines: LINES.slice(0, 3),
				rows: [
					[
						[72, "-"],
						[90, "First item"]
					],
					[
						[72, "-"],
						[90, "Second item"]
					]
				]
			},
			{
				name: "narrow columns under two lines",
				lines: LINES.slice(0, 2),
				rows: [
					[
						[72, "Item"],
						[132, "Amount"],
						[192, "Date"]
					],
					[
						[72, "Rent"],
						[132, "900.00"],
						[192, "May"]
					]
				]
			},
			{
				name: "wider columns under four lines",
				lines: LINES,
				rows: [
					[
						[72, "Name"],
						[162, "Amount"]
					],
					[
						[72, "Alice"],
						[162, "10.00"]
					]
				]
			},
			{
				name: "a cell that reaches under the gap above it",
				lines: LINES,
				rows: [
					[
						[72, "Rent"],
						[190, "900.00"]
					],
					[
						[72, "Water and power"],
						[190, "80.00"]
					]
				]
			},
			{
				name: "one item under a paragraph",
				lines: LINES,
				rows: [
					[
						[72, "1."],
						[102, "Only item"]
					]
				]
			}
		]

		it.each(LAYOUTS)("takes only the cell or item under the point: $name", ({ lines, rows }) => {
			for (const above of [true, false]) {
				const from = above ? lines.length : 0
				const texts = [
					...lines.map((text, index) => [72, 722 - (index + (above ? 0 : rows.length)) * 14, text] as const),
					...rows.flatMap((row, index) => row.map(([x, text]) => [x, 722 - (from + index) * 14, text] as const))
				].sort((a, b) => b[1] - a[1])
				const content = texts.map(([x, y, text]) => `1 0 0 1 ${String(x)} ${String(y)} Tm (${text}) Tj`).join(" ")
				const document = makeDocument({ pages: [{ content: `BT /F1 12 Tf ${content} ET` }] })
				const page = document.loadPage(0)

				expect(readStext(page).blocks).toHaveLength(1)
				page.destroy()

				for (const [x, y, text] of texts)
					expect(target(document, [x + 1, 842 - y - 4], "block").text).toBe(lines.includes(text) ? lines.join("\n") : text)

				document.destroy()
			}
		})

		it("takes a label's value between other lines, and the first line of a clause without its number", () => {
			const labels =
				"BT /F1 12 Tf 72 722 Td (Invoice number) Tj 108 0 Td (12345) Tj -108 -14 Td (Date) Tj 108 0 Td (1 May 2026) Tj -108 -14 Td (Payable within fourteen days of the date) Tj 0 -14 Td (by transfer to the account under this line) Tj ET"
			const invoice = makeDocument({ pages: [{ content: labels }] })

			expect(target(invoice, [184, LINE_Y - 4], "block").text).toBe("12345")
			expect(target(invoice, [76, LINE_Y + 10], "block").text).toBe("Date")
			expect(target(invoice, [76, LINE_Y + 24], "block").text).toBe(
				"Payable within fourteen days of the date\nby transfer to the account under this line"
			)
			invoice.destroy()

			const clause =
				"BT /F1 12 Tf 72 722 Td (1.) Tj 36 0 Td (The first line of a numbered clause that) Tj -36 -14 Td (goes on under its number and ends here) Tj ET"
			const contract = makeDocument({ pages: [{ content: clause }] })

			expect(target(contract, [112, LINE_Y - 4], "block").text).toBe("The first line of a numbered clause that")
			expect(target(contract, [76, LINE_Y + 10], "block").text).toBe("goes on under its number and ends here")
			contract.destroy()
		})

		it("keeps a paragraph whole though a word drawn shorter leaves a hole in a line", () => {
			const content =
				"BT /F1 12 Tf 14 TL 72 722 Td (The parties agreed to it on 1 May 2026) Tj T* (that the) Tj 90 0 Td (are all paid) Tj -90 -14 Td (within a month) Tj ET"
			const document = makeDocument({ pages: [{ content }] })

			expect(target(document, [76, LINE_Y - 4], "block").text).toBe(
				"The parties agreed to it on 1 May 2026\nthat the\nare all paid\nwithin a month"
			)
			document.destroy()
		})

		it("keeps a justified paragraph whole though its words stand far apart, but not a grid of evenly wide gaps", () => {
			for (const [lines, width] of [
				[LEASE, 300],
				[REPAIRS, 230]
			] as const) {
				const paragraph = makeDocument({ pages: [{ content: justified(lines, width) }] })
				const page = paragraph.loadPage(0)

				// Words of some lines are lines of their own to MuPDF.
				expect(readStext(page).blocks[0]?.lines.length).toBeGreaterThan(lines.length)
				page.destroy()

				for (const y of lines.keys())
					expect(target(paragraph, [76, LINE_Y - 4 + y * 13], "block").text.replace(/\s+/g, " ")).toBe(lines.join(" "))

				paragraph.destroy()
			}

			const rows = ["1111 2222 3333 4444", "5555 6666 7777 8888", "9999 1111 2222 3333"]
			const grid = makeDocument({ pages: [{ content: justified([...rows, "0"], 200) }] })

			expect(target(grid, [76, LINE_Y - 4], "block").text.trim()).toBe("1111")
			expect(target(grid, [76, LINE_Y + 9], "block").text.trim()).toBe("5555")
			grid.destroy()
		})

		it("keeps a paragraph whole though every line has a hole, but not rows whose cells line up at an edge", () => {
			// Each line's text, where the text after its hole starts, and that text.
			const block = (rows: readonly (readonly [string, number, string])[]): string =>
				`BT /F1 12 Tf ${rows.map(([before, x, after], index) => `1 0 0 1 72 ${String(722 - index * 14)} Tm (${before}) Tj 1 0 0 1 ${String(x)} ${String(722 - index * 14)} Tm (${after}) Tj`).join(" ")} ET`
			const paragraph = makeDocument({
				pages: [
					{
						content: block([
							["The deal", 160, "between both of the parties ends on the last day"],
							["or of the set", 170, "period that they agreed on."]
						])
					}
				]
			})

			expect(target(paragraph, [76, LINE_Y - 4], "block").text).toBe(
				"The deal\nbetween both of the parties ends on the last day\nor of the set\nperiod that they agreed on."
			)
			paragraph.destroy()

			// The amounts end at one edge: a digit is 6.672 points wide, the point half of that.
			const amounts = [
				["Rent for the rooms on the first floor", 330 - 5.5 * 6.672, "900.00"],
				["Water, power and heating of the rooms", 330 - 4.5 * 6.672, "80.00"],
				["Cleaning of the stairs and hall", 330 - 6.5 * 6.672, "1200.00"]
			] as const
			const table = makeDocument({ pages: [{ content: block(amounts) }] })

			amounts.forEach(([label, x, amount], index) => {
				expect(target(table, [76, LINE_Y - 4 + index * 14], "block").text).toBe(label)
				expect(target(table, [x + 2, LINE_Y - 4 + index * 14], "block").text).toBe(amount)
			})
			table.destroy()
		})

		it("takes the lines of an item, or its bullet, and a whole paragraph beside blanks", () => {
			const bullet = "BT /F1 12 Tf 14 TL 72 722 Td (-) Tj 18 0 Td (First line of it) Tj T* (second line) Tj ET"
			const list = makeDocument({ pages: [{ content: bullet }] })

			for (const y of [LINE_Y - 4, LINE_Y + 10]) {
				expect(target(list, [94, y], "block").text).toBe("First line of it\nsecond line")
				expect(target(list, [94, y], "line").text).not.toContain("\n")
			}
			expect(target(list, [73, LINE_Y - 4], "block").text).toBe("-")
			list.destroy()

			const blanks = "BT /F1 12 Tf 72 722 Td (First line of it) Tj 200 0 Td ( ) Tj -200 -14 Td (second line) Tj 200 0 Td ( ) Tj ET"
			const paragraph = makeDocument({ pages: [{ content: blanks }] })

			expect(
				target(paragraph, [76, LINE_Y - 4], "block")
					.text.split("\n")
					.filter(line => line.trim() !== "")
			).toEqual(["First line of it", "second line"])
			paragraph.destroy()
		})
	})
})

describe("replacing text", () => {
	it(
		"replaces a word in the middle of a line and keeps its neighbours where they were",
		async () => {
			const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
			const before = pageChars(document, 0)
			const edit = word(target(document, [100, LINE_Y - 4]), "brave")
			const overlay = await overlayFor(edit, "BOLD")

			document.enableJournal()

			const result = inOperation(document, () => applyTextEdit(mupdf, document, 0, edit, overlay))

			expect(result).toEqual({ status: "applied", pages: [0] })

			const after = pageChars(document, 0)
			const kept = before.filter(char => !edit.chars.some(gone => gone.c === char.c && gone.x === char.x && gone.y === char.y))

			for (const char of kept) expect(near(after, char.c, char.x, char.y)).toBe(true)
			for (const gone of edit.chars) expect(near(after, gone.c, gone.x, gone.y)).toBe(false)

			const saved = reopen(save(document))
			const text = pageString(saved, 0)

			expect(text).toContain("Hello ")
			expect(text).toContain(" new world")
			expect(text).toContain("BOLD")
			expect(text).toContain(SECOND)

			// The new word starts where the old one did, on its baseline.
			const bold = pageChars(saved, 0).find(char => char.c === "B" && Math.abs(char.y - LINE_Y) < 1)

			expect(bold?.x).toBeCloseTo(edit.frame.origin[0], 0)

			const runs = await pdfjsRuns(save(document), 1)
			const joined = runs.map(run => run.text).join("|")

			expect(joined).toContain("BOLD")
			expect(joined).toContain(SECOND)
			expect(joined).not.toContain("brave")
			saved.destroy()
			document.destroy()
		},
		TIMEOUT
	)

	it("undoes as one step", async () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const edit = target(document, [100, LINE_Y - 4])
		const overlay = await prepareTextEdit(edit, "Replaced line", nodeFontAssets, { bold: true, size: 14 })
		const original = pageString(document, 0)

		document.enableJournal()
		inOperation(document, () => applyTextEdit(mupdf, document, 0, edit, overlay?.bytes ?? null))
		expect(pageString(document, 0)).toContain("Replaced line")
		expect([...fontsOf(document, 0, "R")]).toEqual([expect.stringContaining("Arimo-Bold")])
		expect(pageChars(document, 0).find(char => char.c === "R")?.size).toBeCloseTo(14, 1)
		document.undo()
		expect(pageString(document, 0)).toBe(original)
		document.destroy()
	})

	it("edits text it set before", { timeout: TIMEOUT }, async () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const first = target(document, [100, LINE_Y - 4])

		expect(applyTextEdit(mupdf, document, 0, first, await overlayFor(first, "First edit")).status).toBe("applied")

		const second = target(document, [80, LINE_Y - 4])

		expect(second.text).toBe("First edit")
		expect(second.font).toMatchObject({ family: "arimo", substitute: false })
		expect(applyTextEdit(mupdf, document, 0, second, await overlayFor(second, "Second edit")).status).toBe("applied")

		const text = pageString(reopen(save(document)), 0)

		expect(text).toContain("Second edit")
		expect(text).not.toContain("First")
		expect(text).toContain(SECOND)
		document.destroy()
	})

	it("lays out no text in boxes for a script whose font does not load", async () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const edit = target(document, [76, LINE_Y - 4])
		const offline = {
			open: (file: string) => (file.startsWith("noto/") ? Promise.reject(new Error("offline")) : nodeFontAssets.open(file))
		}

		await expect(prepareTextEdit(edit, "नमस्ते", offline)).rejects.toThrow()
		expect(await prepareTextEdit(edit, "Hello", offline)).not.toBeNull()
		document.destroy()
	})

	it("aborts when removing the text would take a neighbour with it", () => {
		// "B" drawn 7 pt back over "A": its glyph box overlaps A's, so no quad can hold A without catching B.
		const document = makeDocument({ pages: [{ content: "BT /F1 12 Tf 72 722 Td [(A) 580 (B) ( tail)] TJ ET" }] })
		const base = target(document, [80, LINE_Y - 4])
		const edit = narrowTarget(base, 0, 1)

		if (edit === null) throw new Error("No A")

		const original = pageString(document, 0)

		document.enableJournal()

		const result = inOperation(document, () => applyTextEdit(mupdf, document, 0, edit, null))

		expect(result).toEqual({ status: "unsafe" })
		expect(pageString(document, 0)).toBe(original)
		expect(document.canUndo()).toBe(false)
		document.destroy()
	})

	// MuPDF moves what follows a removed glyph of a string it keeps a part of.
	describe("leaves the rest of the line where it was", () => {
		const ROOM = "Room 5 is a 55 free room"
		const KERNED = "[(Ro) 12 (om 5 is) -20 ( a 5) 30.5 (5 fr) 8 (ee r) 15 (oom)] TJ"
		const removed = (document: mupdf.PDFDocument, text: string): void => {
			const before = pageChars(document, 0)
			const at = before
				.map(char => char.c)
				.join("")
				.indexOf(text)
			const base = target(document, [before[0]?.x ?? 0, (before[0]?.y ?? 0) - 3])

			expect(applyTextEdit(mupdf, document, 0, word(base, text), null)).toEqual({ status: "applied", pages: [0] })

			const kept = before.filter((_, index) => index < at || index >= at + text.length)
			const after = pageChars(document, 0)

			expect(after.map(char => char.c)).toEqual(kept.map(char => char.c))
			for (const [index, char] of after.entries()) {
				expect(char.x).toBeCloseTo(kept[index]?.x ?? NaN, 2)
				expect(char.y).toBeCloseTo(kept[index]?.y ?? NaN, 2)
			}
		}

		it.each([
			["a string", `(${ROOM}) Tj`],
			["an array", `[(${ROOM})] TJ`],
			["a kerned array", KERNED],
			["scaled text", `80 Tz 0.5 Tc 3 Tw 2 Ts ${KERNED}`],
			["a string on the next line", `14 TL (Above) Tj (${ROOM}) '`],
			["a string that sets its spacing", `14 TL (Above) Tj 3 0.5 (${ROOM}) "`]
		])("in %s", (_name, show) => {
			for (const text of ["55", "free", "5", "s a", "Room", "room"]) {
				const document = makeDocument({ pages: [{ content: `BT /F1 12 Tf 14 TL 72 722 Td ${show} ( end) Tj T* (Next) Tj ET` }] })
				const above = show.includes("Above")
				const chars = pageChars(document, 0)

				if (above) {
					const page = document.loadPage(0)
					const hit = hitTestText(page, [80, LINE_Y + 11], { unit: "line" })

					page.destroy()

					if (hit.kind !== "target") throw new Error(hit.kind)

					expect(applyTextEdit(mupdf, document, 0, word(hit.target, text), null).status).toBe("applied")

					const at = `Above${ROOM}`.indexOf(text)

					expect(pageChars(document, 0).map(char => [char.c, char.x.toFixed(1)])).toEqual(
						chars.filter((_, index) => index < at || index >= at + text.length).map(char => [char.c, char.x.toFixed(1)])
					)
				} else removed(document, text)

				document.destroy()
			}
		})

		it("in a composite font, a form and a rotated page", () => {
			const codes = arimoCodes(ROOM)

			for (const text of ["55", "free", "5"]) {
				for (const show of [`${codes} Tj`, `[${codes}] TJ`]) {
					const document = makeDocument({ pages: [{ content: `BT /F5 12 Tf 72 722 Td ${show} ET`, rotate: 90 }] })
					const [first] = pageChars(document, 0)
					const page = document.loadPage(0)
					const hit = hitTestText(page, [(first?.x ?? 0) + 3, (first?.y ?? 0) + 3], { unit: "line" })

					page.destroy()

					if (hit.kind !== "target") throw new Error(hit.kind)

					expect(applyTextEdit(mupdf, document, 0, word(hit.target, text), null).status).toBe("applied")
					document.destroy()
				}

				const document = makeDocument({ pages: [{ content: "/X Do 1 0 0 1 0 -100 cm /X Do" }] })
				const resources = document.findPage(0).get("Resources")

				resources.put("XObject", {
					X: document.addStream(`BT /F1 12 Tf 2 22 Td [(${ROOM})] TJ ET`, {
						Type: "XObject",
						Subtype: "Form",
						BBox: [0, 0, 300, 300],
						Matrix: [1, 0, 0, 1, 70, 700],
						Resources: { Font: resources.get("Font") }
					})
				})
				removed(document, text)
				document.destroy()
			}
		})

		it.each([
			["a scaled line far below", "ET BT 80 Tz /F1 12 Tf 72 300 Td [(Kerned) -250 (line) -250 (far)] TJ ET"],
			["a form drawn after its spacing was reset", "1 Tc 0 -50 Td (HEADING) Tj 0 Tc ET /X Do"],
			["a form drawn after its scale was reset", "60 Tz 0 -50 Td (Narrow) Tj 100 Tz ET /X Do"],
			["a form drawn with its spacing", "2 Tc 0 -50 Td (Heading) Tj ET /X Do"]
		])("and %s", (_name, rest) => {
			const document = makeDocument({ pages: [{ content: `BT /F1 12 Tf 72 722 Td (${ROOM}) Tj ${rest}` }] })
			const resources = document.findPage(0).get("Resources")

			resources.put("XObject", {
				X: document.addStream("BT /F1 12 Tf 72 300 Td (Figure) Tj [-300 (one)] TJ ET", {
					Type: "XObject",
					Subtype: "Form",
					BBox: [0, 0, 612, 792],
					Resources: { Font: resources.get("Font") }
				})
			})
			removed(document, "free")
			document.destroy()
		})

		it.each([
			["a graphics state that is not there", "/Nope gs"],
			["outlined text with the lines of a graphics state", "/G gs BT /F1 60 Tf 1 Tr 72 400 Td (Outline) Tj ET"],
			["outlined text with the lines set", "4 w [6 4] 0 d BT /F1 60 Tf 1 Tr 72 400 Td (Outline) Tj ET"]
		])("and %s", (_name, rest) => {
			const document = makeDocument({ pages: [{ content: `BT /F1 12 Tf 72 722 Td (${ROOM}) Tj ET ${rest}` }] })
			// The page below the line edited.
			const below = (): Uint8Array => {
				const page = document.loadPage(0)
				const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray)
				const pixels = pixmap.getPixels().slice(200 * pixmap.getStride())

				pixmap.destroy()
				page.destroy()

				return new Uint8Array(pixels)
			}

			document
				.findPage(0)
				.get("Resources")
				.put("ExtGState", { G: { LW: 4, D: [[6, 4], 0] } })

			const before = below()

			removed(document, "free")
			expect(below()).toEqual(before)
			document.destroy()
		})

		it("and as large as it was, edit after edit", () => {
			const lines = [0.24, 0.48, 0.72].map(width => `${String(width)} w 72 100 m 500 200 l S`).join(" ")
			const document = makeDocument({
				pages: [{ content: `BT /F1 12 Tf 72 722 Td (${ROOM}) Tj ET /G gs BT /F1 60 Tf 2 Tr 0.3 w 72 400 Td (Bold) Tj ET ${lines}` }]
			})
			const resources = document.findPage(0).get("Resources")
			const sets: number[] = []

			resources.put("ExtGState", { G: { LW: 1 } })

			for (const text of ["free", "55", "Room"]) {
				removed(document, text)
				sets.push(document.findPage(0).get("Contents").readStream().asString().split(" gs").length - 1)
			}

			expect(sets[0]).toBeGreaterThan(0)
			expect(sets).toEqual(sets.map(() => sets[0]))
			document.destroy()
		})

		it("comes back with an undo", () => {
			const document = makeDocument({ pages: [{ content: `BT /F1 12 Tf 72 722 Td ${KERNED} ET` }] })

			document.enableJournal()

			const original = save(document)
			const edit = word(target(document, [80, LINE_Y - 4]), "free")

			inOperation(document, () => applyTextEdit(mupdf, document, 0, edit, null))
			expect(pageString(document, 0)).toBe(ROOM.replace("free", ""))
			document.undo()
			expect(save(document)).toEqual(original)
			document.redo()
			expect(pageString(document, 0)).toBe(ROOM.replace("free", ""))
			document.destroy()
		})

		it("rewrites only the lines it edits", () => {
			const document = makeDocument({
				pages: [{ content: `BT /F1 12 Tf 72 722 Td [(${ROOM})] TJ 0 -60 Td [(Below) 20 (this)] TJ ET` }]
			})

			applyTextEdit(mupdf, document, 0, word(target(document, [80, LINE_Y - 4]), "free"), null)
			expect(document.findPage(0).get("Contents").readStream().asString()).toMatch(/\[\(Below\)[\d.]+\(this\)\]TJ/)
			document.destroy()
		})
	})

	it("removes a word though the glyphs after it come back a rounding step away", () => {
		const lines = [
			"The over Quarterly for team jumps while prepared finance fox dog being",
			"lazy are by quick the invoices review The over Quarterly for team",
			"prepared finance fox dog being the brown lazy are by quick the"
		]
		const content = `BT /F1 9.96 Tf 13.27 TL 1 0 0 1 72.713 760.313 Tm ${lines.map(line => `(${line}) Tj`).join(" T* ")} ET`

		for (const text of ["fox", "dog", "for"]) {
			const document = makeDocument({ pages: [{ content }] })
			const edit = word(target(document, [80, 842 - 763], text === "for" ? "block" : "line"), text)

			expect(applyTextEdit(mupdf, document, 0, edit, null)).toEqual({ status: "applied", pages: [0] })
			expect(pageChars(document, 0)).toHaveLength(lines.join("").length - text.length)
			document.destroy()
		}
	})

	it("previews the removal in an abandoned operation, the file and journal unchanged", () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const edit = target(document, [100, LINE_Y - 4])

		document.enableJournal()

		const saved = save(document)
		const position = document.getJournal().position

		document.beginOperation("preview")

		const seen = previewTextEdit(mupdf, document, 0, edit, page =>
			allChars(readStext(page))
				.map(char => char.c)
				.join("")
		)

		document.abandonOperation()

		expect(seen).toBe(SECOND)
		expect(pageString(document, 0)).toContain(LINE)
		expect(document.getJournal().position).toBe(position)
		expect(document.canUndo()).toBe(false)
		expect(save(document)).toEqual(saved)
		document.destroy()
	})

	it("previews nothing for an unsafe removal", () => {
		const document = makeDocument({ pages: [{ content: "BT /F1 12 Tf 72 722 Td [(A) 580 (B) ( tail)] TJ ET" }] })
		const edit = narrowTarget(target(document, [80, LINE_Y - 4]), 0, 1)

		if (edit === null) throw new Error("No A")

		document.enableJournal()
		document.beginOperation("preview")
		expect(previewTextEdit(mupdf, document, 0, edit, () => "drawn")).toBeNull()
		document.abandonOperation()
		expect(document.canUndo()).toBe(false)
		document.destroy()
	})

	it("deletes text when the new text is empty", async () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const edit = word(target(document, [100, LINE_Y - 4]), "brave ")

		expect(await prepareTextEdit(edit, " ", nodeFontAssets)).toBeNull()
		expect(applyTextEdit(mupdf, document, 0, edit, null).status).toBe("applied")
		expect(pageString(document, 0)).toContain("Hello new world")
		document.destroy()
	})

	it("refuses a target whose glyphs are no longer on the page", () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const edit = target(document, [100, LINE_Y - 4])
		const moved: TextEditTarget = { ...edit, chars: edit.chars.map(char => ({ ...char, x: char.x + 3 })) }

		expect(applyTextEdit(mupdf, document, 0, moved, null)).toEqual({ status: "unsafe" })
		expect(pageString(document, 0)).toContain(LINE)
		document.destroy()
	})

	it("leaves other pending redactions as they were, unapplied", async () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const page = document.loadPage(0)
		const first = page.createAnnotation("Redact")

		first.setQuadPoints([[72, SECOND_Y - 10, 120, SECOND_Y - 10, 72, SECOND_Y + 2, 120, SECOND_Y + 2]])
		first.setContents("Pending one")
		first.setAuthor("Reviewer")
		first.setPopup([300, 300, 400, 400])
		first.update()

		const second = page.createAnnotation("Redact")

		second.setRect([400, 600, 500, 650])
		second.setColor([1, 0, 0])
		second.update()

		const snapshot = (annotation: mupdf.PDFAnnotation): Record<string, string> => {
			const out: Record<string, string> = {}

			annotation.getObject().forEach((value, key) => {
				// Indirect numbers change when the file is rewritten: the appearance is compared by its content.
				if (key === "AP") out["AP"] = value.get("N").readStream().asString()
				else if (key !== "P" && key !== "Popup") out[String(key)] = value.resolve().toString()
			})

			return out
		}
		const expected = page.getAnnotations().map(snapshot)

		page.destroy()

		const edit = word(target(document, [100, LINE_Y - 4]), "new")
		const overlay = await overlayFor(edit, "old")

		document.enableJournal()
		expect(inOperation(document, () => applyTextEdit(mupdf, document, 0, edit, overlay)).status).toBe("applied")

		const saved = reopen(save(document))
		const reloaded = saved.loadPage(0)
		const redactions = reloaded.getAnnotations().filter(annotation => annotation.getType() === "Redact")

		expect(redactions.map(snapshot)).toEqual(expected)
		expect(redactions[0]?.getObject().get("Popup").isNull()).toBe(false)
		// Not applied: the text under the first one is still there.
		expect(pageString(saved, 0)).toContain(SECOND)
		reloaded.destroy()
		saved.destroy()
		document.destroy()
	})

	it(
		"sets right-to-left and CJK text in the Noto fallbacks",
		async () => {
			const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
			const arabic = "مرحبا بالعالم"
			const chinese = "中文测试"
			const edit = target(document, [100, LINE_Y - 4])
			const overlay = await overlayFor(edit, arabic, "ar")

			expect(applyTextEdit(mupdf, document, 0, edit, overlay).status).toBe("applied")

			const second = target(document, [100, SECOND_Y - 4])
			const cjkOverlay = await overlayFor(second, chinese, "zh-Hans")

			expect(applyTextEdit(mupdf, document, 0, second, cjkOverlay).status).toBe("applied")

			const bytes = save(document)
			const saved = reopen(bytes)
			const text = pageString(saved, 0)

			for (const char of arabic.replace(" ", "")) expect(text).toContain(char)
			for (const char of chinese) expect(text).toContain(char)
			expect([...fontsOf(saved, 0, "مرحبا")]).toEqual([expect.stringContaining("NotoNaskhArabic")])
			expect([...fontsOf(saved, 0, chinese)]).toEqual([expect.stringMatching(/Noto.*(SC|CJK)/u)])

			const joined = (await pdfjsRuns(bytes, 1)).map(run => run.text).join("")

			expect(joined).toContain(chinese)
			expect(joined).toMatch(/\p{Script=Arabic}{3}/u)

			// Right to left in a frame without a width: the line starts at the old line's start edge.
			const arabicChars = pageChars(saved, 0).filter(char => /\p{Script=Arabic}/u.test(char.c))

			expect(Math.min(...arabicChars.map(char => char.quad[0]))).toBeCloseTo(edit.frame.origin[0], 0)
			saved.destroy()
			document.destroy()
		},
		TIMEOUT
	)

	it("leaves the tags notice to the session's one rule: marked and a structure tree", async () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }], tagged: true })
		const edit = word(target(document, [100, LINE_Y - 4]), "world")

		expect(applyTextEdit(mupdf, document, 0, edit, await overlayFor(edit, "page"))).toEqual({ status: "applied", pages: [0] })
		// /MarkInfo /Marked alone, then a structure tree alone, are not tagged; both are.
		expect(isTagged(document)).toBe(false)

		const root = document.getTrailer().get("Root")

		root.put("StructTreeRoot", document.addObject({ Type: "StructTreeRoot" }))
		expect(isTagged(document)).toBe(true)
		root.delete("MarkInfo")
		expect(isTagged(document)).toBe(false)
		document.destroy()
	})
})

describe("text that no longer fits where it stood", () => {
	const SIZE = 12
	const PARAGRAPH = "BT /F1 12 Tf 14 TL 72 722 Td (Hello brave new world) Tj T* (second line of it) Tj T* (and the third) Tj ET"
	const ROW = "BT /F1 12 Tf 72 722 Td (Unit price) Tj 150 0 Td (Amount) Tj 100 0 Td (99) Tj ET"
	const TABLE = `${ROW} BT /F1 12 Tf 72 706 Td (Next row) Tj 150 0 Td (Two) Tj 100 0 Td (100) Tj ET`

	// `from` of the block at `point` (or of the page's first) changed to `to`, as the editor applies it.
	async function edit(document: mupdf.PDFDocument, from: string, to: string, point: readonly [number, number] | "first block") {
		const before = point === "first block" ? firstBlock(document) : target(document, point, "block")
		const start = before.text.indexOf(from)

		expect(start).toBeGreaterThanOrEqual(0)

		let replaced = 0

		document.enableJournal()

		const outcome = await fitTextEdit(
			before,
			{ start, end: start + from.length, text: to },
			(part, text) => prepareTextEdit(part, text, nodeFontAssets),
			(part, overlay) => {
				replaced = part.chars.length

				return Promise.resolve(
					inOperation(document, () => applyTextEdit(mupdf, document, 0, part, overlay?.bytes ?? null)).status === "applied"
				)
			}
		)

		return { outcome, replaced }
	}

	// `from` of the text at `point` changed to `to`; the glyphs of the page after, line by line
	// (top to bottom, left to right).
	async function change(
		content: string,
		from: string,
		to: string,
		point: readonly [number, number] | "first block" = [76, LINE_Y - 4],
		expected: TextFitOutcome = "applied",
		// Edits applied before it, one by one.
		earlier: readonly (readonly [string, string])[] = []
	) {
		const document = makeDocument({ pages: [{ content }] })

		for (const [old, text] of earlier) expect((await edit(document, old, text, point)).outcome).toBe("applied")

		const { outcome, replaced } = await edit(document, from, to, point)

		expect(outcome).toBe(expected)

		const rows: ReturnType<typeof pageChars>[] = []

		for (const char of pageChars(document, 0)) {
			const row = rows.find(([head]) => head !== undefined && Math.abs(head.y - char.y) < SIZE / 2)

			if (row === undefined) rows.push([char])
			else row.push(char)
		}

		document.destroy()
		rows.sort(([a], [b]) => (a?.y ?? 0) - (b?.y ?? 0))

		return rows.map(row => {
			const inked = row.sort((a, b) => a.x - b.x).filter(char => char.c.trim() !== "")

			inked.forEach((char, index) => {
				const previous = inked[index - 1]

				if (previous !== undefined)
					expect(char.quad[0], `${previous.c} over ${char.c}`).toBeGreaterThan(previous.quad[2] - 0.06 * SIZE)
			})

			return {
				text: row
					.map(char => char.c)
					.join("")
					.replace(/\s+/gu, " ")
					.trim(),
				x: inked[0]?.x ?? 0,
				end: inked.at(-1)?.quad[2] ?? 0,
				y: inked[0]?.y ?? 0,
				replaced
			}
		})
	}

	it.each([
		["an inserted word", "new", "big new"],
		["a longer word", "brave", "extraordinary"],
		["a word that takes the space after it", "brave", "bravery"]
	])("moves the rest of the line for %s", { timeout: TIMEOUT }, async (_name, from, to) => {
		const [line, second] = await change(LATIN_CONTENT, from, to)

		expect(line?.text).toBe(LINE.replace(from, to))
		expect(line?.x).toBeCloseTo(72, 0)
		expect(second?.text).toBe(SECOND)
	})

	it("replaces only the word when the new one fits", { timeout: TIMEOUT }, async () => {
		const [line] = await change(LATIN_CONTENT, "brave", "break")

		expect(line).toMatchObject({ text: "Hello break new world", replaced: 5 })
	})

	it("moves the rest of a paragraph's line that stays inside the block", { timeout: TIMEOUT }, async () => {
		const rows = await change(PARAGRAPH, "line", "short line")

		expect(rows.map(row => row.text)).toEqual(["Hello brave new world", "second short line of it", "and the third"])
		expect(rows[1]?.replaced).toBeLessThan("second line of it".length)
	})

	it("lays out a justified paragraph again for a longer word in a loosely spaced line", { timeout: TIMEOUT }, async () => {
		for (const [lines, width, y, from, to] of [
			[LEASE, 300, 26, "schriftlich", "schriftlichs and"],
			[REPAIRS, 230, 13, "Zustand", "Zustand derselben"]
		] as const) {
			const rows = await change(justified(lines, width), from, to, [76, LINE_Y - 4 + y])

			expect(rows.map(row => row.text).join(" ")).toBe(lines.join(" ").replace(from, to))
		}
	})

	it("wraps the block again when the line would leave it", { timeout: TIMEOUT }, async () => {
		const content =
			"BT /F1 12 Tf 14 TL 72 722 Td (Hello brave new world, here is a full line) Tj T* (second line of it) Tj T* (and the third) Tj ET"
		const rows = await change(content, "brave", "extraordinarily brave")

		expect(rows.map(row => row.text)).toEqual([
			"Hello extraordinarily brave new world,",
			"here is a full line",
			"second line of it",
			"and the third"
		])
		for (const row of rows) expect(row.x).toBeCloseTo(72, 0)
	})

	it.each([
		["in place of a space", " new", "\nnew"],
		["before a word", "new", "\nnew"]
	])("starts the new line at the block's edge for a line break %s", { timeout: TIMEOUT }, async (_name, from, to) => {
		const rows = await change("BT /F1 12 Tf 72 722 Td (Hello brave new world) Tj ET", from, to)

		expect(rows.map(row => row.text)).toEqual(["Hello brave", "new world"])
		expect(rows[1]?.x).toBeCloseTo(72, 0)
	})

	it.each([
		["two lines", ["deal", "set"]],
		["three lines", ["deal", "set", "plan"]],
		["all lines but the last", ["deal", "set", "plan", "sum"]]
	])("lays out a paragraph's line again after a word became shorter on %s", { timeout: TIMEOUT }, async (_name, shorter) => {
		const lines = [
			"The agreement between both of the parties ends on the last day",
			"of the settlement period that was fixed by both of the parties",
			"under the arrangement that the first contract of theirs names",
			"for the settlement of all that one of them owes to the other",
			"according to the first contract."
		]
		const words = ["agreement", "settlement", "arrangement", "settlement"]
		const content = `BT /F1 12 Tf 14 TL 72 722 Td ${lines.map(line => `(${line}) Tj`).join(" T* ")} ET`
		const earlier = shorter.map((word, index) => [words[index] ?? "", word] as const)
		const rows = await change(content, "deal", "settled contract", undefined, "applied", earlier)
		const expected = lines.map((line, index) => line.replace(words[index] ?? "", old => shorter[index] ?? old))

		expect(rows.map(row => row.text).join(" ")).toBe(expected.join(" ").replace("deal", "settled contract"))
	})

	it("moves a paragraph's later lines down for a line break, its widest line kept whole", { timeout: TIMEOUT }, async () => {
		const rows = await change(PARAGRAPH, "line", "\nline")

		expect(rows.map(row => row.text)).toEqual(["Hello brave new world", "second", "line of it", "and the third"])
		rows.forEach((row, index) => {
			expect(row.x).toBeCloseTo(72, 0)
			expect(row.y).toBeCloseTo(LINE_Y + index * 14, 0)
		})
	})

	it("keeps a table's other cells in their columns", { timeout: TIMEOUT }, async () => {
		const wider = await change(TABLE, "Unit", "Single unit", "first block")

		expect(wider.map(row => row.text)).toEqual(["Single unit priceAmount99", "Next rowTwo100"])
		expect(wider[0]?.replaced).toBe("Unit price".length)

		// Wider than its column: the cells after it on the row move, the next row stays. A cell opened by a click has no
		// others to move and is refused, as in the next test.
		const wide = await change(TABLE, "price", "price of the whole thing sold here", "first block")

		expect(wide.map(row => row.text)).toEqual(["Unit price of the whole thing sold here Amount 99", "Next rowTwo100"])

		// A line break stays in its cell.
		const broken = await change(ROW, "price", "\nprice", "first block")

		expect(broken.map(row => row.text)).toEqual(["UnitAmount99", "price"])
		expect(broken[1]?.x).toBeCloseTo(72, 0)
	})

	it("edits a cell of a table on its own, never over its neighbours", { timeout: TIMEOUT }, async () => {
		const amount = [226, LINE_Y - 4] as const
		const rows = await change(TABLE, "Amount", "Sum due", amount)

		expect(rows.map(row => row.text)).toEqual(["Unit priceSum due99", "Next rowTwo100"])

		const gone = await change(TABLE, "Amount", "", amount)

		expect(gone.map(row => row.text)).toEqual(["Unit price99", "Next rowTwo100"])

		for (const text of ["Amount that is due by the end", "Amount\ndue"]) {
			const kept = await change(TABLE, "Amount", text, amount, "crowded")

			expect(kept.map(row => row.text)).toEqual(["Unit priceAmount99", "Next rowTwo100"])
		}
	})

	const LIST =
		"BT /F1 12 Tf 14 TL 72 722 Td (-) Tj 18 0 Td (First item) Tj -18 -14 Td (-) Tj 18 0 Td (Second item) Tj -18 -14 Td (-) Tj 18 0 Td (Third item) Tj ET"
	const BULLET =
		"BT /F1 12 Tf 14 TL 72 722 Td (-) Tj 18 0 Td (First line of the bullet) Tj T* (second line of it) Tj T* (third line) Tj ET"

	it.each([
		["a full stop after a cell", TABLE, "\nAmount", ".\nAmount", ["Unit price.Amount99", "Next rowTwo100"]],
		["a word after a cell", TABLE, "\nAmount", " net\nAmount", ["Unit price netAmount99", "Next rowTwo100"]],
		["a word after the last cell of a row", TABLE, "\nNext", " EUR\nNext", ["Unit priceAmount99 EUR", "Next rowTwo100"]],
		["words after a list item", LIST, "\n-\nSecond", ", (much)\n-\nSecond", ["-First item, (much)", "-Second item", "-Third item"]],
		["a word after the last item", LIST, "Third item", "Third item more", ["-First item", "-Second item", "-Third item more"]]
	])("keeps the rows of a table or list for %s", { timeout: TIMEOUT }, async (_name, content, from, to, expected) => {
		const rows = await change(content, from, to, "first block")

		expect(rows.map(row => row.text)).toEqual(expected)
		expect(rows[0]?.replaced).toBeLessThanOrEqual("Third item".length)
	})

	it.each([
		["a line break in a table's upper row", TABLE, "Unit price", "Unit\nprice"],
		["a line break in a list's first item", LIST, "First item", "First\nitem"],
		["a new line after a list's first item", LIST, "\n-\nSecond", "\nmore\n-\nSecond"],
		["two cells at once", TABLE, "Unit price\nAmount\n99", "Item price\nAmount\n98"]
	])("refuses what would cover or misplace the other rows: %s", { timeout: TIMEOUT }, async (_name, content, from, to) => {
		const rows = await change(content, from, to, "first block", "crowded")

		expect(rows.map(row => row.text)).toEqual(
			content === TABLE ? ["Unit priceAmount99", "Next rowTwo100"] : ["-First item", "-Second item", "-Third item"]
		)
	})

	it.each([
		["a whole table", TABLE, "Unit price\nAmount\n99\nNext row\nTwo\n100", []],
		["a whole list", LIST, "-\nFirst item\n-\nSecond item\n-\nThird item", []],
		["the last item with its bullet", LIST, "\n-\nThird item", ["-First item", "-Second item"]],
		// The same text is left without the item and the bullet after it.
		["an item with its bullet", LIST, "Second item\n-\n", ["-First item", "-Third item"]],
		["a row", TABLE, "\nNext row\nTwo\n100", ["Unit priceAmount99"]],
		["the last cells of a row", ROW, "\nAmount\n99", ["Unit price"]],
		["the end of a cell and the next one", TABLE, " price\nAmount", ["Unit99", "Next rowTwo100"]]
	])("takes out %s and leaves the others where they are", { timeout: TIMEOUT }, async (_name, content, from, expected) => {
		const rows = await change(content, from, "", "first block")

		expect(rows.map(row => row.text)).toEqual(expected)
		rows.forEach(row => {
			expect(row.x).toBeCloseTo(72, 0)
		})
	})

	it("takes out a row whose word the next one begins like", { timeout: TIMEOUT }, async () => {
		const cells = ["Apple", "Apricot", "Avocado"].map(
			(name, index) =>
				`1 0 0 1 72 ${String(722 - index * 16)} Tm (${name}) Tj 1 0 0 1 222 ${String(722 - index * 16)} Tm (${String(index)}) Tj`
		)
		const rows = await change(`BT /F1 12 Tf ${cells.join(" ")} ET`, "Apricot\n1\nAvocado", "Avocado", "first block")

		expect(rows.map(row => row.text)).toEqual(["Apple0", "Avocado2"])
		expect(rows[1]?.y).toBeCloseTo(LINE_Y + 32, 0)
	})

	it.each([
		["a row", ROW, "Unit price\nAmount\n99", "Overall", ["Overall"]],
		["a list", LIST, "-\nFirst item\n-\nSecond item\n-\nThird", "One", ["One item"]],
		["a list, as other lines", LIST, "-\nFirst item\n-\nSecond item\n-\nThird item", "Nothing\nto list", ["Nothing", "to list"]],
		["a numbered line", "BT /F1 12 Tf 72 722 Td (1.) Tj 30 0 Td (Introduction) Tj ET", "\nIntroduction", " Overview", ["1. Overview"]]
	])("sets new text in place of %s", { timeout: TIMEOUT }, async (_name, content, from, to, expected) => {
		const rows = await change(content, from, to, "first block")

		expect(rows.map(row => row.text)).toEqual(expected)
		expect(rows[0]?.x).toBeCloseTo(72, 0)
	})

	it("refuses to set every cell of a row anew at once, one under the other", { timeout: TIMEOUT }, async () => {
		const rows = await change(ROW, "Unit price\nAmount\n99", "Item\nTotal\n98", "first block", "crowded")

		expect(rows.map(row => row.text)).toEqual(["Unit priceAmount99"])
	})

	it("adds no line to a paragraph over the text below it", { timeout: TIMEOUT }, async () => {
		const wrapped = "BT /F1 12 Tf 14 TL 72 722 Td (Hello brave new world, here is a full line) Tj T* (second line) Tj ET"
		const next = (y: number): string => `BT /F1 12 Tf 72 ${String(y)} Td (Next paragraph) Tj ET`
		const lines = ["Hello brave new world, here is a full line", "second line"]
		// Into the empty margin.
		const margin = await change(`${wrapped} ${next(684)}`, "full", "full and longer")

		expect(margin.map(row => row.text)).toEqual([
			"Hello brave new world, here is a full and longer line",
			"second line",
			"Next paragraph"
		])

		// Text beside it.
		const beside = "BT /F1 12 Tf 14 TL 320 722 Td (Beside) Tj T* (it) Tj ET"
		const kept = await change(`${wrapped} ${beside} ${next(684)}`, "full", "full and longer", undefined, "crowded")

		expect(kept.map(row => row.text)).toEqual([`${lines[0] ?? ""}Beside`, `${lines[1] ?? ""}it`, "Next paragraph"])

		const roomy = await change(`${wrapped} ${beside} ${next(670)}`, "full", "full and longer")

		expect(roomy.map(row => row.text)).toEqual([
			"Hello brave new world, here is a fullBeside",
			"and longer lineit",
			"second line",
			"Next paragraph"
		])

		const line = "BT /F1 12 Tf 72 722 Td (Hello brave new world) Tj ET"

		await change(`${line} ${next(702)}`, " new", "\nnew", undefined, "crowded")
		// The last item's new line.
		await change(`${LIST} BT /F1 12 Tf 72 674 Td (Next paragraph) Tj ET`, "Third item", "Third\nitem", "first block", "crowded")
	})

	it.each([
		["a word", "Title here", "here", "here now\n", "Title here now"],
		["a corrected word", "Title here", "here", "hero\n \n", "Title hero"],
		["nothing", "Title here", "here", "here\n", "Title here"],
		["the space it ends in", "Title here ", "here ", "here \n", "Title here"],
		["a word before the space it ends in", "Title here ", "here ", "here now \n", "Title here now"]
	])("leaves out line breaks at the end of the text, typed after %s", { timeout: TIMEOUT }, async (_name, title, from, to, expected) => {
		const below = "BT /F1 12 Tf 14 TL 72 700 Td (The quick brown fox jumps over it all) Tj T* (and the lazy dog) Tj ET"
		const unchanged = to.trim() === from.trim()
		const rows = await change(
			`BT /F1 12 Tf 72 722 Td (${title}) Tj ET ${below}`,
			from,
			to,
			undefined,
			unchanged ? "unchanged" : "applied"
		)

		expect(rows.map(row => row.text)).toEqual([expected, "The quick brown fox jumps over it all", "and the lazy dog"])
		expect(rows[0]?.replaced).toBe(unchanged ? 0 : from.length)
	})

	it("keeps the other styles of a paragraph where the line fits into the empty margin", { timeout: TIMEOUT }, async () => {
		const content =
			"BT /F1 12 Tf 14 TL 72 722 Td (The parties agreed to it on 1 May 2026) Tj T* (that ) Tj /F2 12 Tf 1 0 0 rg (services) Tj 0 g /F1 12 Tf ( are paid) Tj T* (within a month) Tj ET"
		const rows = await change(content, "May", "December")

		expect(rows.map(row => row.text)).toEqual([
			"The parties agreed to it on 1 December 2026",
			"that services are paid",
			"within a month"
		])
		expect(rows[0]?.replaced).toBeLessThanOrEqual("May 2026".length)
	})

	it("wraps a paragraph again whose face comes in two subsets, or whose blanks alone differ", { timeout: TIMEOUT }, async () => {
		const paragraph = (first: string, other: string, blank: string): string =>
			`BT ${first} 14 TL 72 722 Td (The par) Tj ${other} (ti) Tj ${first} (es agreed to it on 1 May 2026) Tj ${blank} ( ) Tj ${first} T* (that services are paid) Tj T* (within a month) Tj ET`
		const document = makeDocument({ pages: [{ content: paragraph("/F6 12 Tf", "/F7 12 Tf", "/F2 12 Tf") }] })

		expect(new Set(pageChars(document, 0).map(char => char.font)).size).toBe(3)
		document.destroy()

		const rows = await change(paragraph("/F6 12 Tf", "/F7 12 Tf", "/F2 12 Tf"), "May", "December")

		expect(rows.map(row => row.text)).toEqual([
			"The parties agreed to it on 1 December",
			"2026",
			"that services are paid",
			"within a month"
		])

		// Another size is a style of its own.
		const sized = await change(paragraph("/F6 12 Tf", "/F7 11 Tf", "/F2 12 Tf"), "May", "December")

		expect(sized[0]?.text).toBe("The parties agreed to it on 1 December 2026")
	})

	it("keeps a wrapped paragraph's lines off the text close beside it", { timeout: TIMEOUT }, async () => {
		const cell = "BT /F1 12 Tf 14 TL 72 722 Td (The quick brown fox jumps over it all) Tj T* (and the lazy dog was sleeping) Tj ET"
		const width = target(makeDocument({ pages: [{ content: cell }] }), [76, LINE_Y - 4], "block").frame.width ?? 0
		const next = `BT /F1 12 Tf 14 TL ${String(72 + width + 10.8)} 722 Td (Next cell text) Tj T* (goes on here) Tj ET`
		const rows = await change(`${cell} ${next}`, "quick", "quicksc")

		expect(rows.map(row => row.text)).toEqual([
			"The quicksc brown fox jumps over itNext cell text",
			"allgoes on here",
			"and the lazy dog was sleeping"
		])
	})

	it("adds no line over text lower down beside the block, and one that ends before it", { timeout: TIMEOUT }, async () => {
		const content = "BT /F1 12 Tf 72 722 Td (Summary) Tj ET BT /F1 12 Tf 200 706 Td (Date of issue 2026) Tj ET"
		const kept = await change(content, "Summary", "Summary\nA longer second line of the summary", undefined, "crowded")

		expect(kept.map(row => row.text)).toEqual(["Summary", "Date of issue 2026"])

		const short = await change(content, "Summary", "Summary\nof the year")

		expect(short.map(row => row.text)).toEqual(["Summary", "of the yearDate of issue 2026"])
	})

	const AGREEMENT =
		"BT /F1 12 Tf 14 TL 72 722 Td (The parties agreed to it on 1 May 2026) Tj T* (that the services are all paid) Tj T* (within a month) Tj ET"

	it.each([
		[
			"beside it, moving it",
			[["paid", "good"]],
			"all",
			"nearly all",
			["The parties agreed to it on 1 May 2026", "that the services are nearly all good", "within a month"]
		],
		[
			"in a line wrapped again",
			[["paid", "good"]],
			"May",
			"December or some other month",
			["The parties agreed to it on 1", "December or some other month 2026", "that the services are all good", "within a month"]
		],
		["itself", [["services", "goods"]], "goods", "wares", [undefined, "that the wares are all paid", "within a month"]],
		[
			"after two others",
			[
				["services", "goods"],
				["May", "June"]
			],
			"the goods",
			"these other goods",
			["The parties agreed to it on 1 June 2026", "that these other goods are all paid", "within a month"]
		]
	] as const)(
		"counts a word an earlier edit set to its paragraph: a change %s",
		{ timeout: TIMEOUT },
		async (_name, earlier, from, to, expected) => {
			const rows = await change(AGREEMENT, from, to, undefined, "applied", earlier)

			expect(rows.map(row => row.text)).toEqual(expected.map(text => text ?? "The parties agreed to it on 1 May 2026"))
		}
	)

	it("prints over no other text inside the block", { timeout: TIMEOUT }, async () => {
		const [first, second] = ["The parties agreed to it on 1 May 2026", "within a month or two from the signature"]
		const paragraph = `BT /F1 12 Tf 16 TL 72 722 Td (${first}) Tj T* (that ) Tj 100 0 Td (paid) Tj -100 -16 Td (${second}) Tj ET`
		// Small text set into the gap of the second line, off its baseline.
		const note = "BT /F1 7 Tf 110 708 Td (see note) Tj ET"
		const kept = await change(`${paragraph} ${note}`, "that", "that all of this", undefined, "crowded")

		expect(kept.map(row => row.text)).toEqual([first, "that see notepaid", second])
	})

	it("adds a line under a mark across the page, and none over text turned by a right angle", { timeout: TIMEOUT }, async () => {
		const address = "BT /F1 12 Tf 72 500 Td (Address: 5 Main Street) Tj ET"
		const [cos, sin] = [Math.SQRT1_2, Math.SQRT1_2]
		const marks = [
			`BT /F1 90 Tf ${String(cos)} ${String(sin)} ${String(-sin)} ${String(cos)} 130 230 Tm (CONFIDENTIAL) Tj ET`,
			"BT /F1 72 Tf 60 470 Td (DRAFT) Tj ET"
		]

		for (const mark of marks) {
			const document = makeDocument({ pages: [{ content: `${address} 0.8 g ${mark}` }] })
			const { outcome } = await edit(document, "Street", "Street\n12345 Town", [76, 338])

			expect(outcome).toBe("applied")
			document.destroy()
		}

		const document = makeDocument({ pages: [{ content: `${address} BT /F1 12 Tf 0 1 -1 0 90 455 Tm (Turned) Tj ET` }] })
		const { outcome } = await edit(document, "Street", "Street\n12345 Town", [76, 338])

		expect(outcome).toBe("crowded")
		document.destroy()
	})

	it("wraps a single line before the text beside it and the page's edge", { timeout: TIMEOUT }, async () => {
		const label = (x: number): string => `BT /F1 12 Tf ${String(x)} 722 Td (Left total due) Tj ET`
		const beside = "BT /F1 12 Tf 14 TL 200 736 Td (Right) Tj T* (block) Tj T* (here) Tj ET"
		const rows = await change(`${label(72)} ${beside}`, "due", "due before the end of the month", [76, LINE_Y - 4])

		expect(rows.map(row => row.text)).toEqual(["Right", "Left total due beforeblock", "the end of the monthhere"])

		const edge = await change(label(400), "due", "due before the end of the month, at the latest", [404, LINE_Y - 4])

		expect(edge.map(row => row.text)).toEqual(["Left total due before the end of the", "month, at the latest"])
		expect(Math.max(...edge.map(row => row.end))).toBeLessThan(595)

		// One word that cannot be wrapped.
		const stretch = "Donaudampfschifffahrtsgesellschaft"

		await change(`${label(72)} ${beside}`, "Left total due", stretch, [76, LINE_Y - 4], "crowded")
	})

	it("ends right-to-left text in place of a line where the line ended", { timeout: TIMEOUT }, async () => {
		const rows = await change("BT /F1 12 Tf 72 722 Td (Hello brave new world) Tj ET", LINE, "שלום\nעולם")
		const end = 72 + 118

		expect(rows).toHaveLength(2)
		for (const row of rows) expect(Math.abs(row.end - end)).toBeLessThan(1)
	})

	it("lays out a bullet's own lines for a line break in it", { timeout: TIMEOUT }, async () => {
		const rows = await change(BULLET, " of the", "\nof the", "first block")

		expect(rows.map(row => row.text)).toEqual(["-First line", "of the bullet", "second line of it", "third line"])
		rows.forEach((row, index) => {
			expect(row.x).toBeCloseTo(index === 0 ? 72 : 90, 0)
			expect(row.y).toBeCloseTo(LINE_Y + index * 14, 0)
		})

		const last = await change(LIST, "Third item", "Third\nitem", "first block")

		expect(last.map(row => row.text)).toEqual(["-First item", "-Second item", "-Third", "item"])
		expect(last[3]?.x).toBeCloseTo(90, 0)
	})

	it("wraps an item, or a paragraph above a list, again when clicked", { timeout: TIMEOUT }, async () => {
		const item =
			"BT /F1 12 Tf 14 TL 72 722 Td (-) Tj 18 0 Td (The first item of the list has a long text) Tj T* (and this is its second line.) Tj ET"
		const wrapped = await change(item, "a long text", "a long and very detailed text by hand", [94, LINE_Y - 4])

		expect(wrapped.length).toBe(3)
		expect(wrapped.map(row => row.text).join(" ")).toBe(
			"-The first item of the list has a long and very detailed text by hand and this is its second line."
		)
		wrapped.slice(1).forEach(row => {
			expect(row.x).toBeCloseTo(90, 0)
		})

		const paragraph =
			"BT /F1 12 Tf 14 TL 72 722 Td (The parties agreed on the terms below, which hold) Tj T* (for a year) Tj T* (-) Tj 18 0 Td (First item) Tj ET"
		const rows = await change(paragraph, "agreed", "agreed in writing")

		expect(rows).toHaveLength(3)
		expect(rows.map(row => row.text).join(" ")).toBe(
			"The parties agreed in writing on the terms below, which hold for a year -First item"
		)
	})

	it("lets short lines under each other grow past the longest, up to the text beside them", { timeout: TIMEOUT }, async () => {
		const address = "BT /F1 12 Tf 14 TL 72 722 Td (John Doe) Tj T* (High Street 12) Tj T* (London) Tj ET"
		const greeting = "BT /F1 12 Tf 72 660 Td (Dear John) Tj ET"
		const rows = await change(`${address} ${greeting}`, "London", "London, United Kingdom")

		expect(rows.map(row => row.text)).toEqual(["John Doe", "High Street 12", "London, United Kingdom", "Dear John"])
		expect(rows[0]?.replaced).toBe("London".length)

		const beside = "BT /F1 12 Tf 14 TL 180 722 Td (Ship to) Tj T* (Jane Doe) Tj T* (Low Street 3) Tj ET"
		const [, , third, fourth] = await change(`${address} ${beside}`, "London", "London, United Kingdom")

		expect(third?.text).toBe("London, UnitedLow Street 3")
		expect(fourth?.text).toBe("Kingdom")
	})

	it("keeps the order of the words in a line of both directions", { timeout: TIMEOUT }, async () => {
		const visual = (text: string): string => [...text].reverse().join("")
		const line = (text: string): string => `BT /F5 14 Tf 72 722 Td ${arimoCodes(text)} Tj ET`
		const [hebrew, more, longer] = ["שלום", "עולם", "שלוםעולם"]
		const [mixed] = await change(line(`Name: ${visual(hebrew)} signed here`), hebrew, longer)

		// A space glyph MuPDF counts to the word on its other side may stay under the new one.
		expect(mixed?.text.replaceAll(" ", "")).toBe(`Name:${visual(longer)}signedhere`)

		const [first] = await change(line(`${visual(hebrew)} Filen ${visual(more)}`), hebrew, longer)

		expect(first?.text.replaceAll(" ", "")).toBe(`${visual(longer)}Filen${visual(more)}`)
	})

	it("replaces more where the rest of a line cannot be removed alone", { timeout: TIMEOUT }, async () => {
		const visual = (text: string): string => [...text].reverse().join("")
		// Words drawn from the right.
		const words = [
			[200, visual("שלום")],
			[168, "Filen"],
			[136, visual("עולם")]
		] as const
		const content = `BT /F5 12 Tf ${words.map(([x, text]) => `1 0 0 1 ${String(x)} 722 Tm ${arimoCodes(text)} Tj`).join(" ")} ET`
		const [row] = await change(content, "Filen", "Filens", [140, LINE_Y - 4])

		expect(row?.text).toBe(`${visual("עולם")} Filens ${visual("שלום")}`)
	})

	it("grows right-to-left text away from the words before it", { timeout: TIMEOUT }, async () => {
		const hebrew = "שלום עולם חדש"
		const visual = (text: string): string => [...text].reverse().join("")
		const content = `BT /F5 14 Tf 172 722 Td ${arimoCodes(visual(hebrew))} Tj ET`
		const end = 172 + 94.4
		const [longer] = await change(content, "עולם", "עולםעולםעולם", [176, LINE_Y - 4])

		expect(longer?.text).toBe(visual("שלום עולםעולםעולם חדש"))
		expect(longer?.end).toBeCloseTo(end, 0)

		const [last] = await change(content, "חדש", "חדשחדשחדש", [176, LINE_Y - 4])

		expect(last).toMatchObject({ text: visual("שלום עולם חדשחדשחדש"), replaced: 3 })
		expect(last?.end).toBeCloseTo(end, 0)
	})
})

describe("text off the horizontal", () => {
	// A point on a glyph, from where MuPDF shows it.
	function hitChar(document: mupdf.PDFDocument, c: string, from: number, unit: "block" | "line" = "line"): TextEditTarget {
		const char = pageChars(document, 0).filter(candidate => candidate.c === c)[from]

		if (char === undefined) throw new Error(`No ${c} on the page`)

		return target(document, [(char.quad[0] + char.quad[6]) / 2, (char.quad[1] + char.quad[7]) / 2], unit)
	}

	// Replaces "brave" with "BOLD" and checks the neighbours stayed and the new word starts at the frame's origin.
	async function replacesBrave(document: mupdf.PDFDocument, base: TextEditTarget): Promise<void> {
		const before = pageChars(document, 0)
		const edit = word(base, "brave")
		const overlay = await overlayFor(edit, "BOLD")

		document.enableJournal()
		expect(inOperation(document, () => applyTextEdit(mupdf, document, 0, edit, overlay))).toEqual({ status: "applied", pages: [0] })

		const after = pageChars(reopen(save(document)), 0)
		const kept = before.filter(char => !edit.chars.some(gone => gone.c === char.c && gone.x === char.x && gone.y === char.y))

		for (const char of kept) expect(near(after, char.c, char.x, char.y)).toBe(true)
		for (const gone of edit.chars) expect(near(after, gone.c, gone.x, gone.y)).toBe(false)

		const bold = after.find(char => char.c === "B")

		expect(bold?.x).toBeCloseTo(edit.frame.origin[0], 0)
		expect(bold?.y).toBeCloseTo(edit.frame.origin[1], 0)
	}

	it(
		"hits and replaces a line on a page turned a quarter",
		async () => {
			const document = makeDocument({ pages: [{ content: LATIN_CONTENT, rotate: 90 }] })
			const edit = hitChar(document, "b", 0)

			expect(edit.text).toBe(LINE)
			// The page is shown turned clockwise: the line runs down the screen.
			expect(edit.frame.direction[0]).toBeCloseTo(0, 5)
			expect(edit.frame.direction[1]).toBeCloseTo(1, 5)
			expect(edit.angle).toBeCloseTo(90, 3)
			expect([edit.pageWidth, edit.pageHeight]).toEqual([842, 595])
			expect(edit.frame.origin[0]).toBeCloseTo(722, 1)
			expect(edit.frame.origin[1]).toBeCloseTo(72, 1)
			await replacesBrave(document, edit)
			document.destroy()
		},
		TIMEOUT
	)

	it(
		"hits and replaces a line on a page whose crop box is away from the origin",
		async () => {
			const document = makeDocument({ pages: [{ content: LATIN_CONTENT, cropBox: [50, 100, 545, 800] }] })
			const edit = hitChar(document, "b", 0)

			expect(edit.text).toBe(LINE)
			expect(edit.frame.direction).toEqual([1, 0])
			expect(edit.angle).toBe(0)
			expect([edit.pageWidth, edit.pageHeight]).toEqual([495, 700])
			// 72 - 50 across, 800 - 722 down.
			expect(edit.frame.origin[0]).toBeCloseTo(22, 1)
			expect(edit.frame.origin[1]).toBeCloseTo(78, 1)
			await replacesBrave(document, edit)
			document.destroy()
		},
		TIMEOUT
	)

	it("reads the angle of text set with a turned matrix, and the line spacing of a turned block", () => {
		const single = makeDocument({ pages: [{ content: "BT /F1 12 Tf 0.866 0.5 -0.5 0.866 100 500 Tm (Angled line) Tj ET" }] })
		const angled = hitChar(single, "g", 0)

		// 30 degrees counter-clockwise in the file is -30 on the screen (y down).
		expect(angled.angle).toBeCloseTo(-30, 1)
		expect(angled.frame.direction[0]).toBeCloseTo(0.866, 3)
		expect(angled.frame.direction[1]).toBeCloseTo(-0.5, 3)
		single.destroy()

		// MuPDF keeps the two turned lines one block on a turned page: shown at 60 degrees.
		const content = "BT /F1 12 Tf 14 TL 0.866 0.5 -0.5 0.866 100 500 Tm (Angled first line) Tj T* (angled second line) Tj ET"
		const block = makeDocument({ pages: [{ content, rotate: 90 }] })
		const edit = hitChar(block, "A", 0, "block")

		expect(edit.text).toBe("Angled first line\nangled second line")
		expect(edit.angle).toBeCloseTo(60, 1)
		expect(edit.frame.lineHeight).toBeCloseTo(14, 1)
		expect(edit.frame.width).toBeGreaterThan(80)
		block.destroy()
	})

	it("puts a space where glyphs placed apart leave a word gap, and narrows by those offsets", () => {
		const document = makeDocument({ pages: [{ content: "BT /F1 12 Tf 72 722 Td [(Glued)-700(words)-700(here)] TJ ET" }] })
		const edit = hitChar(document, "w", 0)

		expect(edit.text).toBe("Glued words here")
		expect(pageString(document, 0)).not.toContain(" ")

		const narrowed = word(edit, "words")

		expect(narrowed.chars.map(char => char.c).join("")).toBe("words")
		expect(narrowed.offsets).toEqual([0, 1, 2, 3, 4])
		expect(narrowed.frame.origin[0]).toBeCloseTo(narrowed.chars[0]?.x ?? 0, 3)
		document.destroy()
	})

	it("reads a right-to-left line drawn left to right in reading order", () => {
		const hebrew = "שלום עולם"
		// Drawn as most producers do: the glyphs in visual order, left to right.
		const document = makeDocument({
			pages: [{ content: `BT /F5 14 Tf 72 722 Td ${arimoCodes([...hebrew].reverse().join(""))} Tj ET` }]
		})
		const chars = pageChars(document, 0)

		expect(chars.length).toBe(hebrew.length)
		expect(chars.every(char => (char.bidi & 1) === 1)).toBe(true)

		const edit = hitChar(document, "ו", 0)

		expect(edit.text).toBe(hebrew)
		expect(
			word(edit, "עולם")
				.chars.map(char => char.c)
				.join("")
		).toBe("עולם")
		document.destroy()
	})
})

describe("adding text", () => {
	it("grafts new text where nothing was", async () => {
		const document = makeDocument({ pages: [{ content: LATIN_CONTENT }] })
		const frame = newTextFrame([72, 300], 18)
		const overlay = await layoutTextOverlay({
			pageWidth: 595,
			pageHeight: 842,
			frame,
			style: {
				font: matchPdfFont({ name: "Helvetica", bold: true, italic: false, serif: false, mono: false }),
				size: 18,
				color: 0x0000ff
			},
			text: "Added note",
			assets: nodeFontAssets
		})

		expect(applyAddText(mupdf, document, 0, overlay.bytes)).toEqual({ pages: [0] })

		const saved = reopen(save(document))
		const added = pageChars(saved, 0).filter(char => Math.abs(char.y - frame.origin[1]) < 1)

		expect(added.map(char => char.c).join("")).toBe("Added note")
		expect(added[0]?.x).toBeCloseTo(72, 0)
		expect(added[0]?.color).toBe(0x0000ff)
		expect(added[0]?.size).toBeCloseTo(18, 1)
		expect(pageString(saved, 0)).toContain(LINE)
		saved.destroy()
		document.destroy()
	})
})
