import * as mupdf from "mupdf"
import { describe, expect, it } from "vitest"
import { calloutEnd, type PdfPoint, type PdfRect } from "../core/pdfedit/annotations"
import { growTextBox, type PdfTextBoxFit } from "../core/pdfedit/textBoxGrow"
import { addCallout, addTextBox, readAnnotation, setAnnotationStyle, setAnnotationText } from "../dom/pdfedit/annotations"
import {
	calloutLeader,
	TEXT_BOX_IDLE,
	textBoxAnchor,
	textBoxEdit,
	textBoxFinish,
	textBoxInput,
	textBoxPointer
} from "../react/pdfedit/tools/textBox"
import { makePdf } from "./pdfedit/fixtures"

// Text boxes that grow with their text: the rect they get, the tool's state while typing, and that MuPDF then shows
// every line.

const PAGE: PdfRect = [0, 0, 600, 800]
const REMARK =
	"Please check the total on this line, it does not match the invoice we received from the supplier. Ask Ann or Bo, they signed the DELIVERY."

const helvetica = new mupdf.Font("Helvetica")
const widths = (size: number) => (parts: readonly string[]) =>
	parts.map(part => {
		let width = 0

		for (const char of part) width += helvetica.advanceGlyph(helvetica.encodeCharacter(char)) * size

		return width
	})

function fit(text: string, extra: Partial<PdfTextBoxFit> = {}): PdfTextBoxFit {
	const size = extra.size ?? 12

	return { text, font: "Helv", size, border: 0, measure: widths(size), ...extra }
}

const height = (rect: PdfRect): number => rect[3] - rect[1]
const inside = (rect: PdfRect, [x, y]: PdfPoint): boolean => x >= rect[0] && x <= rect[2] && y >= rect[1] && y <= rect[3]
const contains = (outer: PdfRect, inner: PdfRect): boolean =>
	outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3]

describe("growing a text box", () => {
	it("keeps a box that shows its text, and an emptied one, and grows another downwards", () => {
		const rect: PdfRect = [100, 100, 300, 140]

		expect(growTextBox(rect, PAGE, fit("Look"))).toBe(rect)
		expect(growTextBox(rect, PAGE, fit("one\ntwo"))).toBe(rect)
		expect(growTextBox([1, 1, 50, 2], PAGE, fit(" \n"))).toEqual([1, 1, 50, 2])

		const grown = growTextBox(rect, PAGE, fit(REMARK))

		expect(grown.slice(0, 3)).toEqual([100, 100, 300])
		expect(height(grown)).toBeGreaterThanOrEqual(4 * 14.4)
		expect(height(growTextBox(rect, PAGE, fit("a\r\nb\rc\nd")))).toBeCloseTo(5 * 14.4)
		// A bigger size, and a border with its padding, need more.
		expect(height(growTextBox(rect, PAGE, fit(REMARK, { size: 24 })))).toBeGreaterThan(2 * height(grown))
		expect(height(growTextBox(rect, PAGE, fit(REMARK, { border: 1 })))).toBeGreaterThan(height(grown))
		// Ideographs wrap without spaces.
		expect(
			height(growTextBox(rect, PAGE, fit("字".repeat(100), { measure: parts => parts.map(part => part.length * 12) })))
		).toBeGreaterThan(6 * 14.4)
	})

	it("moves up at the page's bottom, and stays within the page, never under the size it had", () => {
		const low = growTextBox([100, 760, 300, 800], PAGE, fit(REMARK))

		expect(low[3]).toBe(800)
		expect(low[1]).toBeLessThan(760)
		expect(height(low)).toBeCloseTo(height(growTextBox([100, 100, 300, 140], PAGE, fit(REMARK))))
		expect(growTextBox([100, 700, 300, 740], PAGE, fit(REMARK.repeat(50)))).toEqual([100, 0, 300, 800])

		const across: PdfRect = [100, 780, 300, 820]

		expect(contains(growTextBox(across, PAGE, fit(REMARK)), across)).toBe(true)
	})

	it("never covers a callout's anchor", () => {
		const rect: PdfRect = [100, 100, 300, 140]
		const near = (anchor: PdfPoint, box = PAGE) => growTextBox(rect, box, fit(REMARK, { border: 1, anchor }))
		const free = height(near([20, 120]))

		// Below the box it grows up, above it down.
		for (const anchor of [
			[200, 170],
			[200, 150],
			[200, 60]
		] as const) {
			const grown = near(anchor)

			expect(inside(grown, anchor)).toBe(false)
			expect(height(grown)).toBeCloseTo(free)
			expect(contains(grown, rect)).toBe(true)
		}

		// No room above or below: beside it.
		const beside = growTextBox([100, 0, 300, 40], PAGE, fit(REMARK, { border: 1, anchor: [200, 70] }))

		expect(inside(beside, [200, 70])).toBe(false)
		expect(height(beside)).toBeCloseTo(free)
		expect(beside[2] - beside[0]).toBe(200)
		expect(contains(PAGE, beside)).toBe(true)
		// None there either: as far as there is room.
		expect(inside(near([200, 170], [90, 90, 310, 200]), [200, 170])).toBe(false)
	})

	it("grows a turned box along its own lines", () => {
		const rect: PdfRect = [300, 300, 340, 500]

		const left = growTextBox(rect, PAGE, fit(REMARK, { turn: 90 }))
		const right = growTextBox(rect, PAGE, fit(REMARK, { turn: 270 }))
		const up = growTextBox([100, 300, 300, 340], PAGE, fit(REMARK, { turn: 180 }))

		expect(left.slice(1)).toEqual([300, 340, 500])
		expect(left[0]).toBeLessThan(300)
		expect([right[0], right[1], right[3]]).toEqual([300, 300, 500])
		expect(right[2]).toBeGreaterThan(340)
		expect([up[0], up[2], up[3]]).toEqual([100, 300, 340])
		expect(up[1]).toBeLessThan(300)
		// Laid out with embedded fonts, the text reads upright: this one wraps to the 40 points across.
		expect(growTextBox(rect, PAGE, fit("Привет, как дела у вас сегодня?", { font: "Arimo", turn: 90 })).slice(0, 3)).toEqual([
			300, 300, 340
		])
	})
})

describe("typing into a box that grows", () => {
	const context = { annotations: [], tolerance: 2 }
	const pointer = (type: "down" | "up", point: PdfPoint) => ({ type, page: 2, box: PAGE, point })
	const place = (point: PdfPoint, callout = false) =>
		textBoxPointer(
			textBoxPointer(TEXT_BOX_IDLE, pointer("down", point), context, callout).state,
			pointer("up", point),
			context,
			callout
		).state

	it("keeps the grown part the editor's, and commits it", () => {
		const placed = place([300, 300])
		const typed = textBoxInput(placed, REMARK, rect => growTextBox(rect, PAGE, fit(REMARK)))
		const rect = typed.editing?.rect ?? PAGE

		expect(placed.editing?.rect).toEqual([200, 280, 400, 320])
		expect(height(rect)).toBeGreaterThan(40)
		expect(textBoxPointer(typed, pointer("down", [300, 330]), context).state).toBe(typed)
		expect(textBoxPointer(typed, pointer("down", [300, 700]), context).commit).toEqual({ page: 2, rect, text: REMARK })
	})

	it("ends a callout's leader on the grown box", () => {
		const typed = textBoxInput(place([100, 400], true), REMARK, rect =>
			growTextBox(rect, PAGE, fit(REMARK, { border: 1, anchor: [100, 400] }))
		)
		const { rect, anchor } = textBoxAnchor(typed) ?? { rect: PAGE, anchor: [0, 0] as const }

		expect(height(rect)).toBeGreaterThan(40)
		expect(calloutLeader(rect, anchor).to).toEqual(calloutEnd(rect, [100, 400]))
		expect(textBoxFinish(typed).commit).toEqual({ page: 2, rect, text: REMARK, anchor: [100, 400] })
	})

	it("grows from the box as placed: text taken out again gives the room back, never less than that", () => {
		const placed = place([300, 300])
		const typed = textBoxInput(placed, REMARK, rect => growTextBox(rect, PAGE, fit(REMARK)))

		expect(textBoxInput(typed, "Short", rect => growTextBox(rect, PAGE, fit("Short"))).editing).toEqual({
			...placed.editing,
			text: "Short"
		})
	})

	it("leaves an existing box as it was while its text is as it opened", () => {
		const opened = textBoxEdit(2, 7, [100, 100, 300, 110], "one\rtwo")
		const grow = (rect: PdfRect): PdfRect => growTextBox(rect, PAGE, fit("one\ntwo"))

		expect(textBoxInput(opened, "one\ntwo", grow).editing?.rect).toEqual([100, 100, 300, 110])
		expect(textBoxInput(opened, "one\ntwo!", grow).editing?.rect).toEqual([100, 100, 300, 143.2])
	})
})

describe("a grown text box as MuPDF draws it", () => {
	const NOW = new Date(Date.UTC(2026, 0, 2))
	const style = { page: 0, author: "", now: NOW, font: "Helv", size: 12, color: [0, 0, 0], align: "left" } as const

	function open(rotate: number): { readonly document: mupdf.PDFDocument; readonly box: PdfRect } {
		const document = mupdf.Document.openDocument(makePdf({ pages: 1 }), "application/pdf").asPDF()

		if (document === null) throw new Error("not a PDF")

		document.findPage(0).put("Rotate", rotate)

		const box = document.loadPage(0).getBounds()

		return { document, box }
	}

	// The words the page shows of its text boxes, those cut off by their box left out.
	function shown(document: mupdf.PDFDocument): string {
		const annotation = document.loadPage(0).getAnnotations()[0]
		const list = annotation?.toDisplayList()
		const text = list?.toStructuredText("preserve-whitespace,clip")
		const out = text?.asText() ?? ""

		text?.destroy()
		list?.destroy()

		return out.replace(/\s+/gu, " ").trim()
	}

	it.each([0, 90, 180, 270])("shows a new box's and a callout's last word on a page turned by %i", rotate => {
		for (const anchor of [undefined, [30, 30] as const]) {
			const make = (document: mupdf.PDFDocument, at: PdfRect) =>
				anchor === undefined
					? addTextBox(document, { ...style, rect: at, text: REMARK })
					: addCallout(document, { ...style, rect: at, text: REMARK, anchor })
			const rect: PdfRect = [100, 100, 300, 140]
			const { document: cut } = open(rotate)

			make(cut, rect)
			expect(shown(cut)).not.toContain("DELIVERY")

			const { document, box } = open(rotate)
			const grown = growTextBox(rect, box, fit(REMARK, { border: anchor === undefined ? 0 : 1, anchor }))
			const { ref } = make(document, grown)

			expect(shown(document)).toBe(REMARK)

			const info = readAnnotation(document, 0, ref.id)

			expect(info).toMatchObject({ size: 12, align: "left" })
			expect(info?.turn).toBeUndefined()
			expect(info?.anchor === undefined).toBe(anchor === undefined)

			for (const [side, value] of (info?.rect ?? PAGE).entries()) expect(value).toBeCloseTo(grown[side] ?? Number.NaN, 2)
		}
	})

	it("shows every line of a box turned from its page, changed with its rect", () => {
		for (const turn of [90, 180, 270]) {
			const { document, box } = open(0)
			const sideways = turn !== 180
			const rect: PdfRect = sideways ? [300, 300, 340, 500] : [100, 300, 300, 340]
			const { ref } = addTextBox(document, { ...style, rect, text: "Short" })

			document
				.findPage(0)
				.get("Annots")
				.get(0)
				.put("Rotate", 360 - turn)

			const info = readAnnotation(document, 0, ref.id)

			expect(info?.turn).toBe(turn)
			setAnnotationText(document, ref, REMARK, NOW, growTextBox(rect, box, fit(REMARK, { turn })))
			expect(shown(document)).toBe(REMARK)
		}
	})

	it("shows every line in another size and face, the rect set along with it", () => {
		const { document, box } = open(0)
		const rect: PdfRect = [100, 100, 300, 170]
		const { ref } = addTextBox(document, { ...style, rect, text: REMARK })
		const courier = (parts: readonly string[]) => parts.map(part => part.length * 0.6 * 18)

		setAnnotationStyle(
			document,
			ref,
			{ font: "Cour", size: 18 },
			NOW,
			growTextBox(rect, box, fit(REMARK, { font: "Cour", size: 18, measure: courier }))
		)
		expect(shown(document)).toBe(REMARK)
	})
})
