import type { PDFDocument, PDFObject, PDFWidget } from "mupdf"
import { at, deref, fieldType, ref } from "../fields"
import { copyDirect } from "../pages/ownCopies"

// Draws a form widget through MuPDF and mends the fonts its appearance names. MuPDF embeds a face once per document and
// reuses that object from a table of its own, which an undone or abandoned operation does not clear: the object is gone,
// and every appearance drawn later in that face would show nothing.

// What the drawing of a widget depends on, inheritable from its field.
const DRAWN_KEYS = ["FT", "Ff", "DA", "Q", "MK", "BS", "Border", "MaxLen", "Opt", "TI", "Rect", "Lang"]

// Whether the objects of an embedded font are all there. A missing one resolves to null.
function fontIntact(font: PDFObject): boolean {
	const descendant = ref(deref(font), "DescendantFonts", 0)
	const descriptor = ref(deref(descendant), "FontDescriptor")
	const parts = [
		font,
		ref(deref(font), "ToUnicode"),
		descendant,
		descriptor,
		...["FontFile", "FontFile2", "FontFile3"].map(key => ref(deref(descriptor), key))
	]

	return parts.every(part => !part.isIndirect() || !part.resolve().isNull())
}

function appearanceFonts(widget: PDFObject): PDFObject {
	return at(widget, "AP", "N", "Resources", "Font")
}

function appearanceStream(widget: PDFObject): string | null {
	const normal = ref(widget, "AP", "N")

	return normal.isStream() ? normal.readStream().asString() : null
}

// The same widget showing `text`, alone in a document of its own (whose font table is empty).
function copiedWidget(document: PDFDocument, scratch: PDFDocument, widget: PDFObject, text: string): PDFObject | null {
	const copy = scratch.newDictionary()

	copy.put("Type", scratch.newName("Annot"))
	copy.put("Subtype", scratch.newName("Widget"))
	copy.put("T", scratch.newString("copy"))

	for (const key of DRAWN_KEYS) {
		const value = deref(widget.getInheritable(key))

		if (!value.isNull()) copy.put(key, scratch.graftObject(value))
	}

	const listed = scratch.newArray()
	const form = scratch.newDictionary()

	listed.push(scratch.addObject(copy))
	form.put("Fields", listed)

	for (const key of ["DA", "Q"]) {
		const value = at(document.getTrailer(), "Root", "AcroForm", key)

		if (!value.isNull()) form.put(key, scratch.graftObject(value))
	}

	const root = scratch.getTrailer().get("Root")
	// Chinese, Japanese and Korean text takes the face of the document's language.
	const language = at(document.getTrailer(), "Root", "Lang")

	root.put("AcroForm", form)

	if (!language.isNull()) root.put("Lang", scratch.graftObject(language))

	scratch.insertPage(-1, scratch.addPage([0, 0, 612, 792], 0, scratch.newDictionary(), ""))
	scratch.findPage(0).put("Annots", listed)

	const page = scratch.loadPage(0)

	try {
		const [drawn] = page.getWidgets()

		if (drawn === undefined) return null
		if (fieldType(deref(drawn.getObject())) === "Ch") drawn.setChoiceValue(text)
		else drawn.setTextValue(text)

		drawn.update()

		return drawn.getObject()
	} finally {
		page.destroy()
	}
}

function mendFonts(document: PDFDocument, widget: PDFObject, text: string): void {
	const fonts = appearanceFonts(widget)
	const lost = new Map<string, number>()

	if (!fonts.isDictionary()) return

	fonts.forEach((font, key) => {
		if (typeof key === "string" && font.isIndirect() && !fontIntact(font)) lost.set(key, font.asIndirect())
	})

	if (lost.size === 0) return

	// The module is only at hand through the document's own class.
	const scratch = new (document.constructor as new () => PDFDocument)()

	try {
		const copy = copiedWidget(document, scratch, widget, text)

		// The same drawing names the same fonts in the same places.
		if (copy === null || appearanceStream(copy) !== appearanceStream(widget)) return

		const found = appearanceFonts(copy)

		// Under its old number, where MuPDF's table looks for it.
		for (const [key, number] of lost) document.newIndirect(number).writeObject(document.graftObject(ref(found, key)).resolve())
	} finally {
		scratch.destroy()
	}
}

// What MuPDF reads from a widget alone, though its field may hold it: the text's alignment, and a list box's options and
// the first of them listed.
const TEXT_KEYS = ["Q"]
const LIST_KEYS = ["Q", "Opt", "TI"]

// Runs `draw` while the widgets (references) hold those entries of their fields themselves: copies, since MuPDF records
// a change of a direct array under the object it was last put into. A drawing may leave a widget's number with another
// dictionary, so the entries are taken away from the one it has afterwards.
export function withFieldEntries(document: PDFDocument, widgets: readonly PDFObject[], list: boolean, draw: () => void): void {
	const lent: { readonly widget: PDFObject; readonly key: string }[] = []

	for (const widget of widgets) {
		const dict = deref(widget)

		for (const key of list ? LIST_KEYS : TEXT_KEYS) {
			const value = dict.getInheritable(key)

			if (value.isNull() || !ref(dict, key).isNull()) continue

			dict.put(key, copyDirect(document, value))
			lent.push({ widget, key })
		}
	}

	try {
		draw()
	} finally {
		for (const { widget, key } of lent) deref(widget).delete(key)
	}
}

// Has MuPDF generate the widget's appearance at its next update, as after any entry set through it.
export function requestDrawing(widget: PDFWidget): void {
	const object = deref(widget.getObject())
	const unset = ref(object, "F").isNull()

	widget.setFlags(widget.getFlags())

	if (unset) object.delete("F")
}

// Regenerates the appearance of a widget showing `text`, when it changed.
export function drawWidget(document: PDFDocument, widget: PDFWidget, text: string): void {
	widget.update()
	mendFonts(document, widget.getObject(), text)
}
