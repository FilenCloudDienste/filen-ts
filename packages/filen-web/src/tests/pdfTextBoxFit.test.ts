import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PdfAnnotationInfo, PdfRect } from "@filen/office/core/pdfedit/annotations"
import type { PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfAnnotationStore } from "@/features/pdf/annotations/annotationStore"
import { changeText, grownRect } from "@/features/pdf/annotations/textBoxFit"

// The rect a changed text box takes along, from the box as the editor has it when the change runs.

// Every character is as wide as its face makes it: half an em, a monospace face's 0.6.
class Canvas {
	getContext() {
		const context = {
			font: "",
			measureText: (text: string) => ({
				width: text.length * Number.parseFloat(context.font) * (context.font.includes("monospace") ? 0.6 : 0.5)
			})
		}

		return context
	}
}

beforeEach(() => {
	vi.stubGlobal("OffscreenCanvas", Canvas)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

const BOX: PdfAnnotationInfo = {
	page: 1,
	id: 7,
	type: "FreeText",
	rect: [100, 100, 300, 130],
	color: [0, 0, 0],
	interiorColor: null,
	opacity: 1,
	width: 0,
	author: "",
	created: null,
	modified: null,
	// Two lines of 32 and 4 characters, 192 and 24 points wide.
	text: "aaaaaaaa bbbbbbb ccccccc ddddddd\nlast",
	replyTo: null,
	geometry: "rect",
	locked: false,
	font: "Helv",
	size: 12
}
// Its rect for five lines: a line to spare, 14.4 points each.
const FIVE_LINES = [100, 100, 300, expect.closeTo(186.4) as number]
const REF = { page: 1, id: 7 }

// The engine numbers the box's page `page` by the time it answers.
function editor(info: PdfAnnotationInfo | null, page = 1) {
	const call = vi.fn((op: string, _args: unknown) =>
		op === "annotations"
			? Promise.resolve([{ page, annotations: info === null ? [] : [info] }])
			: Promise.resolve([{ width: 600, height: 800, label: "" }])
	)
	const dispatch = vi.fn((_command: string, _args: unknown) => Promise.resolve({}))
	const dispatchText = vi.fn((_command: string, _args: unknown) => Promise.resolve({}))

	return { call, dispatch, dispatchText, session: { engine: { call }, dispatch, dispatchText } as unknown as PdfEditSessionModel }
}

const storeWith = (textBox: boolean): PdfAnnotationStore => ({ mayBeTextBox: () => textBox }) as unknown as PdfAnnotationStore
const lines = (count: number): string => Array.from({ length: count }, () => "x").join("\n")

describe("the rect a text box grows to", () => {
	it("fits more lines, a wider face and a callout's frame, on the page as it is numbered by then", async () => {
		const { call, session } = editor(BOX, 4)

		expect(await grownRect(session, REF, { text: lines(5) })).toEqual({ rect: FIVE_LINES })
		expect(call.mock.calls).toEqual([
			["annotations", { pages: [1] }],
			["pages", { from: 4, count: 1 }]
		])
		// The first line wraps in Courier.
		expect((await grownRect(session, REF, { font: "Cour" })).rect?.[3]).toBeCloseTo(100 + 4 * 14.4)

		const callout = { ...BOX, width: 1, anchor: [200, 150] as const }
		const { rect } = await grownRect(editor(callout).session, REF, { text: lines(5) })

		// Upwards, off the spot it points at.
		expect(rect?.[3]).toBeLessThan(150)
		expect((rect?.[3] ?? 0) - (rect?.[1] ?? 0)).toBeCloseTo(6 * 14.4 + 4)
	})

	it("is left out where the box stays as it is: the text fits, did not change, or is no text box's", async () => {
		const small: PdfRect = [100, 100, 300, 110]

		expect(await grownRect(editor(BOX).session, REF, { text: "short" })).toEqual({})
		expect(await grownRect(editor({ ...BOX, rect: small, text: "a\rb" }).session, REF, { text: "a\nb" })).toEqual({})
		expect(await grownRect(editor({ ...BOX, rect: small }).session, REF, { font: "Helv" })).toEqual({})
		expect(await grownRect(editor({ ...BOX, type: "Square" }).session, REF, { text: lines(9) })).toEqual({})
		expect(await grownRect(editor(null).session, REF, { text: lines(9) })).toEqual({})
	})

	it("goes with the text in one command; a failed read leaves the change without it", async () => {
		const box = editor(BOX)

		await changeText(box.session, storeWith(true), REF, lines(5))
		expect(box.dispatchText.mock.calls).toEqual([["annotations.text", { ...REF, text: lines(5), rect: FIVE_LINES }]])

		const failing = editor(BOX)

		failing.call.mockRejectedValue(new Error("read failed"))
		await changeText(failing.session, storeWith(true), REF, lines(5))
		expect(failing.dispatchText.mock.calls).toEqual([["annotations.text", { ...REF, text: lines(5) }]])

		const note = editor(BOX)

		await changeText(note.session, storeWith(false), REF, lines(5))
		expect(note.dispatch.mock.calls).toEqual([["annotations.text", { ...REF, text: lines(5) }]])
		expect(note.call).not.toHaveBeenCalled()
	})
})
