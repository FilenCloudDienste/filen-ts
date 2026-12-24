import { afterEach, describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { matchPdfFont } from "../../core/pdfedit/fontMatch"
import { newTextFrame } from "../../dom/pdfedit/textEdit/target"
import type { PdfWatermarkSpec } from "../../core/pdfedit/pageMarks"
import { textFontResource } from "../../core/pdfedit/textFonts"
import { budget } from "../timing"
import { makePdf } from "./fixtures"
import { startEngine, stopEngines } from "./harness"

// Text laid out ahead of a command, asked whether a font here draws all of it: only an emoji has no glyph in any of
// them; tabs and line breaks are laid out, never drawn as a missing glyph.

afterEach(stopEngines)

const TIMEOUT = budget(60_000)
const EMOJI = "Approved 👍"
const DRAWN = [
	"Hello",
	"日本語",
	"שלום",
	"a\tb",
	"one\r\ntwo\rthree\n\tfour",
	"one\vtwo\fthree\u0085four\u2028five\u2029six",
	"Tokyo\u3000東京",
	"東京\u3000Tokyo"
]
const BOX = { page: 0, author: "Ann Lee", rect: [72, 100, 300, 200], font: "Arimo", size: 14, color: [0, 0, 0], align: "left" }

function pageText(bytes: Uint8Array, page = 0): string {
	const document = new mupdf.PDFDocument(bytes)
	const text = document.loadPage(page).toStructuredText("preserve-whitespace")
	const out = text.asText()

	text.destroy()
	document.destroy()

	return out
}

async function opened() {
	const engine = startEngine(makePdf({ pages: 1 }))

	await engine.open()

	return engine.client
}

describe("characters no font draws", () => {
	it(
		"are told of in a new text box, tabs and line breaks drawn as such",
		async () => {
			const client = await opened()
			const prepare = (text: string) =>
				client.call("annotationTextPrepare", { command: "annotations.textBox", args: { ...BOX, text } })

			expect((await prepare(EMOJI))?.missing).toBe(true)

			for (const text of DRAWN) expect((await prepare(text))?.missing, JSON.stringify(text)).toBe(false)

			// A space no font here has, hanging past the end of its line.
			expect((await prepare("Tokyo\u1680"))?.missing).toBe(false)
			expect((await prepare("To\u1680kyo"))?.missing).toBe(true)

			for (const text of ["one\r\ntwo\rthree\n\tfour", "one\vtwo\fthree\u2028four"]) {
				const prepared = await prepare(text)

				expect(
					pageText(prepared?.bytes ?? new Uint8Array())
						.split("\n")
						.map(line => line.trim())
						.filter(line => line !== ""),
					JSON.stringify(text)
				).toEqual(["one", "two", "three", "four"])
			}

			// The annotation keeps the text as it was given.
			const tabbed = { ...BOX, text: "a\tb" }
			const layout = await prepare(tabbed.text)

			await client.call("dispatch", { command: "annotations.textBox", args: { ...tabbed, layout } } as never)

			const [page] = await client.call("annotations", { pages: [0] })

			expect(page?.annotations.map(annotation => annotation.text)).toEqual(["a\tb"])
		},
		TIMEOUT
	)

	it(
		"are told of in the boxes a command makes or changes, not in another box laid out with them",
		async () => {
			const client = await opened()
			const first = { ...BOX, text: EMOJI }
			const layout = await client.call("annotationTextPrepare", { command: "annotations.textBox", args: first })

			await client.call("dispatch", { command: "annotations.textBox", args: { ...first, layout } } as never)

			const second = await client.call("annotationTextPrepare", { command: "annotations.textBox", args: { ...BOX, text: "Plain" } })

			expect(second?.entries).toHaveLength(2)
			expect(second?.missing).toBe(false)

			// Imported: a box a standard face shows (not laid out), then one laid out with the box above.
			const imported = (text: string) => ({
				xfdf: new TextEncoder().encode(
					"<?xml version='1.0' encoding='UTF-8'?><xfdf xmlns='http://ns.adobe.com/xfdf/' xml:space='preserve'><annots>" +
						"<freetext page='0' rect='72,600,300,650' name='f1'><defaultappearance>/Helv 14 Tf 0 0 0 rg</defaultappearance>" +
						"<contents>Hi</contents></freetext>" +
						`<freetext page='0' rect='72,500,300,550' name='f2'><defaultappearance>/${textFontResource("Arimo")} 14 Tf 0 0 0 rg</defaultappearance>` +
						`<contents>${text}</contents></freetext></annots></xfdf>`
				)
			})
			const plain = await client.call("annotationTextPrepare", { command: "annotations.importXfdf", args: imported("Plain") })

			expect(plain?.entries).toHaveLength(2)
			expect(plain?.missing).toBe(false)
			expect(
				(await client.call("annotationTextPrepare", { command: "annotations.importXfdf", args: imported(EMOJI) }))?.missing
			).toBe(true)
		},
		TIMEOUT
	)

	it(
		"are told of in new page text and in page marks",
		async () => {
			const client = await opened()
			const source = {
				frame: newTextFrame([72, 72], 12),
				size: 12,
				color: 0,
				font: matchPdfFont({ name: "", bold: false, italic: false, serif: false, mono: false }),
				pageWidth: 595,
				pageHeight: 842
			}
			const mark = (text: string): PdfWatermarkSpec => ({
				kind: "watermark",
				text,
				angle: 0,
				style: { face: "sans", bold: false, size: 10, color: 0, opacity: 1 }
			})

			expect((await client.call("textPrepare", { source, text: EMOJI, style: {} }))?.missing).toBe(true)
			expect((await client.call("marksPrepare", { pages: [0], spec: mark(EMOJI) })).missing).toBe(true)

			const text = await client.call("textPrepare", { source, text: "a\tb", style: {} })
			const marks = await client.call("marksPrepare", { pages: [0], spec: mark("a\tb") })

			expect([text?.missing, marks.missing]).toEqual([false, false])
			expect(pageText(text?.bytes ?? new Uint8Array()).trim()).toBe("a b")
		},
		TIMEOUT
	)
})
