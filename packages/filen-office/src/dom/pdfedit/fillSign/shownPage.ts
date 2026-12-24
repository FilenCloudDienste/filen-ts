import type { Device, Matrix, PDFDocument, PDFPage, PDFWidget } from "mupdf"
import { isFatalEngineError } from "../context"
import { at, ref } from "../fields"
import { fieldOf } from "./fields"
import { drawChosen, fieldDrawing, fieldText, FormScripts, showsOther } from "./formScripts"
import { copyWidgets, type WidgetCopy } from "./widgetFonts"

// A page loaded to be drawn. Under the form's /NeedAppearances MuPDF draws every widget of a page it loads from its
// value, as the flag asks (what is stored may be older than the value, or empty), but from the value itself: a combo
// box would show its export value, an amount no format, a list box no chosen option. Such widgets are drawn from copies
// in a document of their own. The page's document is never changed for it: a drawing that fails inside MuPDF leaves an
// open operation unbalanced, and what it changed could not be taken back.

export interface ShownPage {
	readonly page: PDFPage
	// Whether a widget is drawn from a copy: the page's own drawing shows it otherwise.
	readonly copied: boolean
	// The page's annotations and form fields, drawn over its contents.
	runAnnotations(device: Device, matrix: Matrix): void
}

interface ShownWidgets {
	// In the page's order, a copy in place of each widget that has one.
	readonly widgets: readonly PDFWidget[]
	destroy(): void
}

function needsAppearances(document: PDFDocument): boolean {
	const flag = at(document.getTrailer(), "Root", "AcroForm", "NeedAppearances")

	return flag.isBoolean() && flag.asBoolean()
}

// Null when a broken form makes `run` fail: what it was for shows its value.
function attempt<T>(run: () => T): T | null {
	try {
		return run()
	} catch (error) {
		if (isFatalEngineError(error)) throw error

		return null
	}
}

// What a widget's copy is to show; null for a widget that shows its value, holds another than its field's, or holds
// rich text, which is drawn instead of the value.
function copyOf(widget: PDFWidget, scripts: FormScripts): WidgetCopy | null {
	const object = widget.getObject()
	const drawing = fieldDrawing(fieldOf(object), scripts)

	if (drawing === null || drawing.value === "" || !showsOther(drawing) || fieldText(object) !== drawing.value) return null
	if (!ref(object, "RV").isNull()) return null

	return { widget: object, text: drawing.list ? null : drawing.text }
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u
const inkOf = (text: string): string => text.normalize("NFKC").replace(/\s/gu, "")

// Whether the copy's face has a glyph for each character: a lost one is drawn as another, in a Chinese, Japanese or
// Korean face as nothing. Read back from the drawing, which may leave out lines past the field's box (never told from
// lost characters in such a face); the plain characters are in every face.
function drawsText(copy: PDFWidget, text: string): boolean {
	if (!/[^\0-\u007f]/u.test(text)) return true
	// Never drawn.
	if (/[\u{10000}-\u{10ffff}]/u.test(text)) return false

	const list = copy.toDisplayList()

	try {
		const read = list.toStructuredText("clip=no")
		const drawn = inkOf(read.asText())
		const own = inkOf(text)

		read.destroy()

		return drawn === own || (drawn !== "" && own.startsWith(drawn) && !CJK.test(text))
	} finally {
		list.destroy()
	}
}

function shownWidgets(document: PDFDocument, page: PDFPage): ShownWidgets | null {
	const own = page.getWidgets()
	const scripts = new FormScripts()
	const copies = own.map(widget => attempt(() => copyOf(widget, scripts)))
	const copied = copies.filter(copy => copy !== null)

	if (copied.length === 0) return null

	// The module is only at hand through the document's own class.
	const scratch = new (document.constructor as new () => PDFDocument)()

	try {
		const scratchPage = copyWidgets(document, scratch, copied, page.getObject())
		const drawn = scratchPage.getWidgets().values()
		const widgets = own.map((widget, index) => {
			const text = copies[index]?.text
			const copy = text === undefined ? undefined : drawn.next().value

			if (copy === undefined || (typeof text === "string" && !drawsText(copy, text))) return widget
			if (text === null) drawChosen(scratch, copy)

			return copy
		})

		return {
			widgets,
			destroy: () => {
				scratchPage.destroy()
				scratch.destroy()
			}
		}
	} catch (error) {
		scratch.destroy()

		throw error
	}
}

// Runs `draw` on a page the caller loaded and closes.
export function drawShownPage<T>(document: PDFDocument, page: PDFPage, draw: (shown: ShownPage) => T): T {
	let shown: ShownWidgets | null = null

	try {
		if (needsAppearances(document)) shown = attempt(() => shownWidgets(document, page))

		return draw({
			page,
			copied: shown !== null,
			runAnnotations: (device, matrix) => {
				page.runPageAnnots(device, matrix)

				if (shown === null) page.runPageWidgets(device, matrix)
				else for (const widget of shown.widgets) widget.run(device, matrix)
			}
		})
	} finally {
		shown?.destroy()
	}
}

// Runs `draw` on the page and closes it.
export function withShownPage<T>(document: PDFDocument, index: number, draw: (shown: ShownPage) => T): T {
	const page = document.loadPage(index)

	try {
		return drawShownPage(document, page, draw)
	} finally {
		page.destroy()
	}
}
