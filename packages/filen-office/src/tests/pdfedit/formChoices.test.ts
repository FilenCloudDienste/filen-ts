import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { moveFormField, updateFormField } from "../../dom/pdfedit/formDesign"
import { describeWidget, resetForm, setFieldValue } from "../../dom/pdfedit/fillSign"
import { scrubTermsForRedaction } from "../../dom/pdfedit/redact/scrub"
import { loadIdentity, signBytes } from "../pdfSignCreateFixtures"
import { verifyBytes } from "../pdfSignFixtures"

// How choice fields are drawn over real MuPDF: a combo box shows its option's label while /V keeps the export value, a
// list box highlights its chosen options, and text in an embedded face survives an undone edit.

const open: mupdf.PDFDocument[] = []

afterEach(() => {
	for (const document of open.splice(0)) document.destroy()
})

function track(document: mupdf.PDFDocument): mupdf.PDFDocument {
	document.disableJS()
	open.push(document)

	return document
}

const FF_COMBO = 1 << 17
const FF_EDIT = 1 << 18
const FF_MULTI_SELECT = 1 << 21
const COUNTRIES = [
	["DE", "Germany"],
	["FR", "France"],
	["IT", "Italy"]
] as const
const RECT = [72, 700, 272, 772] as const

type Options = readonly (readonly [string, string])[]

function optionArray(document: mupdf.PDFDocument, options: Options): mupdf.PDFObject {
	const array = document.newArray()

	for (const [value, label] of options) {
		const pair = document.newArray()

		pair.push(document.newString(value))
		pair.push(document.newString(label))
		array.push(pair)
	}

	return array
}

// One choice field named "field"; with `pages` over one, or `apart`, a widget of it on each page.
function choice(flags: number, options: Options, entries: Record<string, unknown> = {}, pages = 1, apart = pages > 1): mupdf.PDFDocument {
	const document = track(new mupdf.PDFDocument())
	const font = document.addSimpleFont(new mupdf.Font("Helvetica"))
	const field = document.addObject({ FT: "Ch", Ff: flags, T: "(field)", DA: "(/Helv 11 Tf 0 g)", ...entries })
	const form = document.addObject({ DA: "(/Helv 11 Tf 0 g)", DR: { Font: { Helv: font } } })
	const fields = document.newArray()
	const kids = document.newArray()

	field.put("Opt", optionArray(document, options))
	fields.push(field)
	form.put("Fields", fields)
	document.getTrailer().get("Root").put("AcroForm", form)

	for (let index = 0; index < pages; index++) {
		document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, document.newDictionary(), ""))

		const page = document.findPage(index)
		const widget = apart ? document.addObject({}) : field

		widget.put("Type", document.newName("Annot"))
		widget.put("Subtype", document.newName("Widget"))
		widget.put("F", 4)
		widget.put("Rect", [...RECT])
		widget.put("P", page)

		if (apart) {
			widget.put("Parent", field)
			kids.push(widget)
		}

		const annots = document.newArray()

		annots.push(widget)
		page.put("Annots", annots)
	}

	if (apart) field.put("Kids", kids)

	return document
}

function reopen(document: mupdf.PDFDocument): mupdf.PDFDocument {
	return track(new mupdf.PDFDocument(document.saveToBuffer("garbage=yes,compress").asUint8Array().slice()))
}

function field(document: mupdf.PDFDocument): mupdf.PDFObject {
	return document.getTrailer().get("Root", "AcroForm", "Fields", 0)
}

function widgetOn(page: mupdf.PDFPage): mupdf.PDFWidget {
	const [widget] = page.getWidgets()

	if (widget === undefined) throw new Error("no widget")

	return widget
}

function choose(document: mupdf.PDFDocument, ...values: string[]): void {
	const page = document.loadPage(0)

	setFieldValue(document, page, 0, widgetOn(page).getObject().asIndirect(), { kind: "choice", values })
	page.destroy()
}

function drawnText(document: mupdf.PDFDocument, index = 0): string {
	const page = document.loadPage(index)
	const text = widgetOn(page).toDisplayList().toStructuredText("").asText().trim()

	page.destroy()

	return text
}

function stream(document: mupdf.PDFDocument): string {
	const normal = field(document).get("AP", "N")

	return normal.isStream() ? normal.readStream().asString() : ""
}

// Which of the box's lines (from its top, `advance` points each) are drawn on the highlight, from rendered pixels at
// the box's right inner edge, where no text reaches.
function highlighted(document: mupdf.PDFDocument, advance: number, lines: number, index = 0): number[] {
	const page = document.loadPage(index)
	const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
	const pixels = pixmap.getPixels().slice()
	const stride = pixmap.getStride()
	const found: number[] = []

	for (let line = 0; line < lines; line++) {
		const x = RECT[2] - 6
		const y = Math.floor(842 - RECT[3] + 2 + (line + 0.6) * advance)
		const at = y * stride + x * 3
		const [r = 0, g = 0, b = 0] = pixels.slice(at, at + 3)

		if (b > r + 30 && g > r) found.push(line)
	}

	pixmap.destroy()
	page.destroy()

	return found
}

// MuPDF's line heights: in standard faces, and laid out with fallback faces.
const PLAIN = 11 * 1.116
const LAID_OUT = 11 * 1.2
const COLOURS: Options = [
	["r", "Red"],
	["g", "Green"],
	["b", "Blue"],
	["y", "Yellow"]
]

describe("a combo box with export values", () => {
	it("draws the chosen option's label and stores its export value, after a save too", () => {
		const document = choice(FF_COMBO, COUNTRIES)

		choose(document, "FR")

		for (const read of [document, reopen(document)]) {
			expect(field(read).get("V").asString()).toBe("FR")
			expect(drawnText(read)).toBe("France")
		}
	})

	it("draws every widget of the field so, on pages loaded later too", () => {
		const document = choice(FF_COMBO, COUNTRIES, {}, 2)

		choose(document, "FR")
		expect([drawnText(document, 0), drawnText(document, 1)]).toEqual(["France", "France"])

		const again = reopen(document)
		const page = again.loadPage(0)

		moveFormField(again, page, widgetOn(page).getObject().asIndirect(), [72, 100, 300, 130])
		page.destroy()
		expect([drawnText(again, 0), drawnText(again, 1)]).toEqual(["France", "France"])
		expect(field(again).get("V").asString()).toBe("FR")
		expect(widgetOn(again.loadPage(0)).getObject().get("V").isNull()).toBe(true)
	})

	it("draws the default option's label after a reset, and nothing without one", () => {
		const document = choice(FF_COMBO, COUNTRIES, { DV: "(IT)" })

		choose(document, "FR")
		resetForm(document)
		expect(field(document).get("V").asString()).toBe("IT")
		expect(drawnText(document)).toBe("Italy")

		field(document).delete("DV")
		resetForm(document)
		expect(field(document).get("V").isNull()).toBe(true)
		expect(drawnText(document)).toBe("")
	})

	it("draws a changed field on every page, whatever was drawn for its widgets before", () => {
		const document = choice(FF_COMBO, COUNTRIES, { DV: "(IT)" }, 3)

		choose(document, "FR")
		choose(document, "DE")
		expect([0, 1, 2].map(index => drawnText(document, index))).toEqual(["Germany", "Germany", "Germany"])
		expect(["V", "DV"].map(key => field(document).get(key).asString())).toEqual(["DE", "IT"])

		resetForm(document)
		expect([0, 1, 2].map(index => drawnText(reopen(document), index))).toEqual(["Italy", "Italy", "Italy"])
		expect(["V", "DV"].map(key => field(document).get(key).asString())).toEqual(["IT", "IT"])
	})

	it("draws the chosen option as its changed list names it, and nothing once it is gone", () => {
		const document = choice(FF_COMBO, COUNTRIES)
		const update = (value: string): void => {
			const page = document.loadPage(0)

			updateFormField(document, page, 0, widgetOn(page).getObject().asIndirect(), { options: [{ value, label: value }] })
			page.destroy()
		}

		choose(document, "DE")
		update("DE")
		expect([drawnText(document), drawnText(reopen(document))]).toEqual(["DE", "DE"])

		update("FR")
		expect(field(document).get("V").isNull()).toBe(true)
		expect([drawnText(document), drawnText(reopen(document))]).toEqual(["", ""])
	})

	it("draws and stores what is chosen when its widgets repeat the field's default value, or its value", () => {
		const document = choice(FF_COMBO, COUNTRIES, { DV: "(FR)" }, 2)
		const kid = (read: mupdf.PDFDocument, index: number, key: string): mupdf.PDFObject => field(read).get("Kids", index, key)

		for (const index of [0, 1]) field(document).get("Kids", index).put("DV", document.newString("FR"))

		choose(document, "FR")
		choose(document, "DE")

		for (const read of [document, reopen(document)]) {
			expect([drawnText(read, 0), drawnText(read, 1)]).toEqual(["Germany", "Germany"])
			expect(field(read).get("V").asString()).toBe("DE")
			expect([0, 1].map(index => kid(read, index, "V").isNull())).toEqual([true, true])
			expect([0, 1].map(index => kid(read, index, "DV").asString())).toEqual(["FR", "FR"])
		}

		// The reset gives each of them a value of its own.
		resetForm(document)
		expect([drawnText(document, 0), drawnText(document, 1)]).toEqual(["France", "France"])
		choose(document, "IT")

		for (const read of [document, reopen(document)]) {
			expect([drawnText(read, 0), drawnText(read, 1)]).toEqual(["Italy", "Italy"])
			expect(describeWidget(widgetOn(read.loadPage(1)), 1).value).toBe("IT")
		}
	})

	it("draws typed text that is no option as it is", () => {
		const document = choice(FF_COMBO | FF_EDIT, COUNTRIES)
		const page = document.loadPage(0)

		setFieldValue(document, page, 0, widgetOn(page).getObject().asIndirect(), { kind: "text", text: "Spain" })
		page.destroy()
		expect(field(document).get("V").asString()).toBe("Spain")
		expect(drawnText(document)).toBe("Spain")
	})
})

describe("a list box's chosen options", () => {
	it("are highlighted, after a save too, and plain again after a reset", () => {
		const document = choice(0, COLOURS)

		choose(document, "b")
		expect(highlighted(document, PLAIN, 4)).toEqual([2])
		expect(highlighted(reopen(document), PLAIN, 4)).toEqual([2])
		expect(drawnText(document).split(/\s+/u)).toEqual(["Red", "Green", "Blue", "Yellow"])

		choose(document, "r")
		expect(highlighted(document, PLAIN, 4)).toEqual([0])
		expect(stream(document).match(/ rg\n(?:\S+ \S+ \S+ \S+ re\n)+f\nQ/gu)).toHaveLength(1)

		resetForm(document)
		expect(highlighted(document, PLAIN, 4)).toEqual([])
	})

	it("are highlighted one by one in a multiple selection, and cleared with it", () => {
		const document = choice(FF_MULTI_SELECT, COLOURS)

		choose(document, "y", "g")
		expect(highlighted(document, PLAIN, 4)).toEqual([1, 3])
		expect(String(field(document).get("V"))).toBe("[(g)(y)]")
		expect(String(field(document).get("I"))).toBe("[1 3]")
		expect(highlighted(reopen(document), PLAIN, 4)).toEqual([1, 3])

		choose(document)
		expect(highlighted(document, PLAIN, 4)).toEqual([])
		expect(field(document).get("V").isNull()).toBe(true)
		expect(field(document).get("I").isNull()).toBe(true)
	})

	it("replace the highlight and the indices another program stored", () => {
		for (const flags of [0, FF_MULTI_SELECT]) {
			const document = choice(flags, COLOURS, { V: "(r)" })
			const appearance = document.addStream("0 0.5 1 rg 0 56 200 14 re f % foreign", {
				Type: "XObject",
				Subtype: "Form",
				BBox: [0, 0, 200, 72]
			})
			const states = document.newDictionary()

			states.put("N", appearance)
			field(document).put("AP", states)
			field(document).put("I", [0])

			const read = reopen(document)

			choose(read, "g")
			expect(stream(read)).not.toContain("foreign")
			expect(highlighted(read, PLAIN, 4)).toEqual([1])
			expect(String(field(read).get("I"))).toBe("[1]")

			resetForm(read)
			expect(highlighted(read, PLAIN, 4)).toEqual([])
			expect(field(read).get("I").isNull()).toBe(true)
		}
	})

	it("are highlighted over all of an option's lines, and from the box's top index", () => {
		const long = "an option far too long for one line of this narrow box, broken in two"
		const document = choice(0, [
			["a", "one"],
			["b", long],
			["c", "three"]
		])

		choose(document, "b")
		expect(highlighted(document, PLAIN, 4)).toEqual([1, 2])
		choose(document, "c")
		expect(highlighted(document, PLAIN, 4)).toEqual([3])

		const scrolled = choice(0, COLOURS, { TI: 1 })

		choose(scrolled, "b")
		expect(highlighted(scrolled, PLAIN, 4)).toEqual([1])
		choose(scrolled, "r")
		expect(highlighted(scrolled, PLAIN, 4)).toEqual([])
	})

	it("are highlighted in text laid out with a fallback face, where each option is one line", () => {
		const document = choice(0, [
			["1", "Żółty"],
			["2", "Łosoś"],
			["3", "Zielony"],
			["4", "x"]
		])

		choose(document, "2")
		expect(highlighted(document, LAID_OUT, 4)).toEqual([1])

		// An option before it may take more than one line: none is marked rather than a wrong one.
		const broken = choice(0, [
			["1", "Ż".repeat(60)],
			["2", "Łosoś"],
			["3", "c"],
			["4", "d"],
			["5", "e"]
		])

		choose(broken, "2")
		expect(highlighted(broken, LAID_OUT, 5)).toEqual([])
	})

	it.each([[["中文", "日本", "abc"]], [["빨강", "초록 a", "파랑"]], [["あか", "x みどり y", "あお"]], [["𠀀𠀀𠀀𠀀", "日本", "中文"]]])(
		"are highlighted in Chinese, Japanese and Korean text (%j)",
		labels => {
			const document = choice(
				0,
				labels.map((label, index) => [String(index), label])
			)

			for (const index of [0, 1, 2]) {
				choose(document, String(index))
				expect(highlighted(document, PLAIN, 3)).toEqual([index])
			}

			expect(highlighted(reopen(document), PLAIN, 3)).toEqual([2])
		}
	)

	it("are listed and highlighted in widgets apart from the field that holds the options", () => {
		for (const flags of [0, FF_MULTI_SELECT]) {
			for (const pages of [1, 2]) {
				const document = choice(flags, COLOURS, { DV: "(b)" }, pages, true)
				const check = (read: mupdf.PDFDocument, line: number): void => {
					for (let index = 0; index < pages; index++) {
						expect(drawnText(read, index).split(/\s+/u)).toEqual(["Red", "Green", "Blue", "Yellow"])
						expect(highlighted(read, PLAIN, 4, index)).toEqual([line])
						// The options stay the field's.
						expect(field(read).get("Kids", index, "Opt").isNull()).toBe(true)
					}
				}

				choose(document, "g")
				check(document, 1)
				check(reopen(document), 1)

				const page = document.loadPage(0)
				const widget = widgetOn(page).getObject().asIndirect()

				moveFormField(document, page, widget, [72, 400, 272, 472])
				moveFormField(document, page, widget, [RECT[0], 842 - RECT[3], RECT[2], 842 - RECT[1]])
				page.destroy()
				check(document, 1)

				resetForm(document)
				check(document, 2)
				check(reopen(document), 2)
			}
		}
	})

	it("are listed from the top index the field holds for its widgets", () => {
		const document = choice(0, COLOURS, { TI: 1 }, 1, true)

		document.enableJournal()
		document.beginOperation("choose")
		choose(document, "b")
		document.endOperation()
		expect(drawnText(document).split(/\s+/u)).toEqual(["Green", "Blue", "Yellow"])
		expect(highlighted(document, PLAIN, 4)).toEqual([1])

		document.undo()
		expect(String(field(document).get("Kids", 0, "Opt"))).toBe("null")
		document.redo()
		expect(highlighted(reopen(document), PLAIN, 4)).toEqual([1])
	})

	it("keep a redaction of the options that is undone, after the widgets were drawn", () => {
		for (const above of ["field", "its parent"]) {
			for (const edit of ["choose", "move", "reset"]) {
				const document = choice(0, [], { DV: "(Red)" }, 1, true)
				const owner = above === "field" ? field(document) : document.addObject({ T: "(form)" })
				const options = document.newArray()
				const before = ["Red", "Łukasz Kowalski", "Green"]
				const listed = (read: mupdf.PDFDocument): string[] => {
					const held = field(read).get("Opt")

					return Array.from({ length: held.length }, (_, index) => held.get(index).asString())
				}

				for (const option of before) options.push(document.newString(option))

				if (above !== "field") {
					const child = field(document)

					child.delete("Opt")
					child.put("Parent", owner)
					owner.put("Kids", [child])
					document.getTrailer().get("Root", "AcroForm").put("Fields", [owner])
				}

				owner.put("Opt", options)
				document.enableJournal()
				document.beginOperation(edit)

				if (edit === "choose") choose(document, "Green")
				else if (edit === "reset") resetForm(document)
				else {
					const page = document.loadPage(0)

					moveFormField(document, page, widgetOn(page).getObject().asIndirect(), [72, 400, 272, 472])
					page.destroy()
				}

				document.endOperation()
				document.beginOperation("redact")
				scrubTermsForRedaction(mupdf, document, [{ text: "Kowalski", matchCase: true, wholeWord: false }])
				document.endOperation()
				expect(listed(document), `${above}, ${edit}`).toEqual(["Red", "Łukasz ", "Green"])
				document.undo()
				expect(listed(document), `${above}, ${edit}`).toEqual(before)
				expect(listed(reopen(document)), `${above}, ${edit}`).toEqual(before)
			}
		}
	})

	it("stay a change the signers allowed when a signed form is filled in", async () => {
		const document = choice(FF_MULTI_SELECT, COLOURS)
		const signed = await signBytes(document.saveToBuffer("").asUint8Array().slice(), await loadIdentity("rsa2048"))
		const read = track(new mupdf.PDFDocument(signed))

		choose(read, "y", "g")

		const { signatures } = await verifyBytes(read.saveToBuffer("incremental").asUint8Array().slice())

		expect(signatures[0]?.changes).toEqual({ allowed: true, kinds: ["form"] })
	})
})

describe("text in widgets apart from their field", () => {
	// Where the field's text starts, from the left of the page.
	function start(document: mupdf.PDFDocument): number {
		const page = document.loadPage(0)
		let left = Infinity

		widgetOn(page)
			.toDisplayList()
			.toStructuredText("")
			.walk({
				onChar: (_character, origin) => {
					left = Math.min(left, origin[0])
				}
			})
		page.destroy()

		return left
	}

	it("is aligned as the field says", () => {
		const build = (apart: boolean): mupdf.PDFDocument => {
			const document = choice(0, [], { FT: "Tx", Q: 2, DV: "(7)" }, 1, apart)

			field(document).delete("Opt")

			return document
		}
		const fill = (document: mupdf.PDFDocument): number => {
			const page = document.loadPage(0)

			setFieldValue(document, page, 0, widgetOn(page).getObject().asIndirect(), { kind: "text", text: "12.50" })
			page.destroy()

			return start(document)
		}
		const merged = build(false)
		const apart = build(true)

		expect(fill(merged)).toBeGreaterThan(200)
		expect(fill(apart)).toBe(start(merged))
		resetForm(merged)
		resetForm(apart)
		expect(start(apart)).toBe(start(merged))
		expect(field(apart).get("Kids", 0, "Q").isNull()).toBe(true)
	})

	it("leaves the alignment to the field when a widget is drawn for the first time", () => {
		const document = choice(0, [], { FT: "Tx", Q: 2, V: "(7)" }, 2)

		field(document).delete("Opt")
		document.enableJournal()

		const page = document.loadPage(0)

		document.beginOperation("require")
		updateFormField(document, page, 0, widgetOn(page).getObject().asIndirect(), { required: true })
		document.endOperation()
		page.destroy()

		for (const read of [document, reopen(document)])
			for (const index of [0, 1]) expect(field(read).get("Kids", index, "Q").isNull()).toBe(true)
	})
})

describe("text in an embedded face", () => {
	it.each([
		["", "Żółty", "Łosoś"],
		["ja", "漢字說明", "漢字"],
		["zh-CN", "漢字說明", "漢字"],
		["zh-Hant", "漢字說明", "漢字"],
		["ko", "漢字說明", "漢字"]
	])("is drawn again after the edit that embedded the face was undone (language %j)", (language, one, two) => {
		const document = choice(FF_COMBO, [
			["1", one],
			["2", two]
		])

		if (language !== "") document.getTrailer().get("Root").put("Lang", document.newString(language))

		document.enableJournal()

		const edit = (value: string): void => {
			document.beginOperation("choose")
			choose(document, value)
			document.endOperation()
		}
		const ink = (read: mupdf.PDFDocument): number => {
			const page = read.loadPage(0)
			const pixmap = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceGray, false, true)
			const dark = pixmap.getPixels().reduce((count, value) => (value < 128 ? count + 1 : count), 0)

			pixmap.destroy()
			page.destroy()

			return dark
		}

		edit("1")

		const expected = ink(document)

		expect(expected).toBeGreaterThan(0)

		// Twice: the font mended after the first undo goes with the second.
		for (let round = 0; round < 2; round++) {
			document.undo()
			edit("1")
			expect(ink(document)).toBe(expected)
		}

		document.undo()
		document.redo()
		expect(ink(document)).toBe(expected)
		edit("2")
		document.undo()
		expect(ink(document)).toBe(expected)
		expect(ink(reopen(document))).toBe(expected)
		expect(describeWidget(widgetOn(document.loadPage(0)), 0).value).toBe("1")
	})
})
