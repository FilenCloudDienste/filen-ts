import type { PDFDocument, PDFObject, PDFPage, PDFWidget } from "mupdf"
import type { PdfPageRect } from "../../../core/pdfedit/visualSignature"
import { collectFields, deref, fieldType, lazyPages, MAX_FIELD_DEPTH, MAX_FIELDS, ref, type FieldRecord } from "../fields"
import {
	committedText,
	drawShown,
	dropWidgetValues,
	fieldDrawing,
	FormPages,
	FormScripts,
	redrawField,
	showsOther,
	showTextValue,
	whileShown,
	type FieldDrawing
} from "./formScripts"

// AcroForm fields of an open MuPDF document: what a field overlay shows (kind, value, flags, options, the /TU
// label) and the value setters a form edit applies. Each setter changes one field and regenerates the appearance
// of every widget of that field (a field may have widgets on several pages: a radio group, a repeated name); it
// returns the pages it touched so the caller re-renders only those. Journal operations are the caller's: one
// setter call is one form edit. A password field (PDF 32000-1 §12.7.4.3: its value should not be stored) is never
// filled here: its value would be written into the file. Scripts never run (the session disables JavaScript): a text
// field's standard helper actions are done without them (formScripts.ts); any other script is left unrun.

export type PdfFieldKind = "text" | "checkbox" | "radio" | "combo" | "list" | "button" | "signature"

export interface PdfFieldOption {
	// What the field stores (/Opt export value).
	readonly value: string
	// What a viewer shows.
	readonly label: string
}

export interface PdfFormField {
	// The widget, by its object number (stable across journal steps, unlike its index on the page).
	readonly widget: number
	readonly page: number
	// Page space, y down (MuPDF's).
	readonly rect: PdfPageRect
	// Fully qualified field name, as the document wrote it. Never put into the DOM (dom/pdf/formWidgets.ts).
	readonly name: string
	readonly kind: PdfFieldKind
	// The field's accessible name: /TU, else its partial name (/T).
	readonly label: string
	// /TU alone; empty when the field has none.
	readonly tooltip: string
	// text/combo: the text; checkbox/radio: the field's state name ("Off" when none); list: the first selection.
	readonly value: string
	// Every selected export value (list and combo; one for a single selection, none when empty).
	readonly selected: readonly string[]
	// checkbox/radio: this widget's on state (its value when checked or chosen).
	readonly onState: string | null
	// checkbox/radio: what the widget exports when on: its /Opt entry when the field has /Opt (whose on states may then
	// be mere indices, "0", "1", …), else its on state.
	readonly exportValue: string | null
	readonly readOnly: boolean
	readonly required: boolean
	readonly password: boolean
	readonly multiline: boolean
	readonly comb: boolean
	// 0: no limit.
	readonly maxLength: number
	readonly multiSelect: boolean
	// An editable combo box accepts text that is not an option.
	readonly editable: boolean
	readonly options: readonly PdfFieldOption[]
	// The widget's annotation flags hide it (Hidden or NoView, PDF 32000-1 Table 165): viewers draw nothing there, so
	// no control is drawn over it and nothing fills it unseen.
	readonly hidden: boolean
}

const FLAG_HIDDEN = 1 << 1
const FLAG_NO_VIEW = 1 << 5

export type PdfFieldValue =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "checkbox"; readonly checked: boolean }
	// Chooses this widget's option of its radio group.
	| { readonly kind: "radio" }
	| { readonly kind: "choice"; readonly values: readonly string[] }

// invalid: the field's keystroke or validate action (a standard helper) refuses the value.
export type PdfFieldRefusal = "readOnly" | "password" | "wrongKind" | "notAnOption" | "notFound" | "invalid"

// A setter refused: nothing changed.
export class PdfFieldError extends Error {
	override readonly name = "PdfFieldError"
	readonly reason: PdfFieldRefusal

	constructor(reason: PdfFieldRefusal) {
		super(`form field edit refused: ${reason}`)
		this.reason = reason
	}
}

const FF_REQUIRED = 1 << 1
const FF_MULTI_SELECT = 1 << 21
const FF_EDIT = 1 << 18

function kindOf(widget: PDFWidget): PdfFieldKind {
	switch (widget.getFieldType()) {
		case "text":
			return "text"
		case "checkbox":
			return "checkbox"
		case "radiobutton":
			return "radio"
		case "combobox":
			return "combo"
		case "listbox":
			return "list"
		case "signature":
			return "signature"
		default:
			return "button"
	}
}

function stringOf(object: PDFObject): string | null {
	const value = deref(object)

	return value.isString() ? value.asString() : value.isName() ? value.asName() : null
}

// The widget's on state: the name of its normal appearance that is not Off.
function onStateOf(widget: PDFWidget): string | null {
	const normal = deref(widget.getObject().get("AP", "N"))
	let state: string | null = null

	if (normal.isDictionary()) {
		normal.forEach((_value, key) => {
			if (state === null && typeof key === "string" && key !== "Off") state = key
		})
	}

	return state
}

// A button field's /Opt: one export value per widget in its /Kids (ISO 32000-1 §12.7.4.2.4), inheritable. Null when
// the field has none.
export function buttonOptions(field: PDFObject): PDFObject | null {
	const dict = deref(field)
	const type = deref(dict.getInheritable("FT"))
	const options = deref(dict.getInheritable("Opt"))

	return type.isName() && type.asName() === "Btn" && options.isArray() ? options : null
}

// The place of widget object `widget` among the widgets of `field` (its /Kids); 0 for a field that is its own widget,
// -1 when it is not one of them.
export function widgetIndex(field: PDFObject, widget: number): number {
	const kids = deref(deref(field).get("Kids"))

	if (!kids.isArray()) return field.isIndirect() && field.asIndirect() === widget ? 0 : -1

	for (let index = 0; index < kids.length; index++) {
		const kid = kids.get(index)

		if (kid.isIndirect() && kid.asIndirect() === widget) return index
	}

	return -1
}

// A button widget's export value: its /Opt entry when its field has one for it, else its on state.
function exportValueOf(widget: PDFWidget, onState: string | null): string | null {
	if (onState === null) return null

	const object = widget.getObject()
	const field = fieldOf(object)
	const options = buttonOptions(field)

	if (options === null || !object.isIndirect()) return onState

	const index = widgetIndex(field, object.asIndirect())

	return (index >= 0 && index < options.length ? stringOf(options.get(index)) : null) ?? onState
}

// The terminal field a widget belongs to: the widget itself when it carries a name, else the nearest named parent.
// Kept as the reference the document holds (an indirect object), so its kids can be told apart by number.
export function fieldOf(widget: PDFObject): PDFObject {
	let current = widget

	for (let depth = 0; depth < MAX_FIELD_DEPTH; depth++) {
		if (!deref(current).get("T").isNull()) return current

		const parent = deref(current).get("Parent")

		if (!deref(parent).isDictionary()) return current

		current = parent
	}

	return current
}

// Every widget object of the field `widget` belongs to (itself included), as object numbers.
export function siblingWidgets(widget: PDFObject): number[] {
	const field = fieldOf(widget)
	const numbers: number[] = []
	const visit = (node: PDFObject, depth: number): void => {
		const kids = deref(deref(node).get("Kids"))

		if (!kids.isArray()) {
			if (node.isIndirect()) numbers.push(node.asIndirect())

			return
		}

		for (let index = 0; index < kids.length && numbers.length < MAX_FIELDS; index++) {
			const kid = kids.get(index)

			if (depth < MAX_FIELD_DEPTH) visit(kid, depth + 1)
		}
	}

	visit(field, 0)

	return numbers
}

export function selectedValues(widget: PDFWidget): string[] {
	const value = deref(deref(fieldOf(widget.getObject())).getInheritable("V"))

	if (value.isArray()) {
		const values: string[] = []

		for (let index = 0; index < value.length; index++) {
			const item = stringOf(value.get(index))

			if (item !== null) values.push(item)
		}

		return values
	}

	const single = stringOf(value)

	return single === null || single === "" ? [] : [single]
}

export function optionsOf(widget: PDFWidget): PdfFieldOption[] {
	const values = widget.getOptions(true)
	const labels = widget.getOptions(false)

	return values.map((value, index) => ({ value, label: labels[index] ?? value }))
}

function rectOf(widget: PDFWidget): PdfPageRect {
	const [x0, y0, x1, y1] = widget.getRect()

	return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
}

export function describeWidget(widget: PDFWidget, page: number): PdfFormField {
	const kind = kindOf(widget)
	const flags = widget.getFieldFlags()
	const choice = kind === "combo" || kind === "list"
	const selected = choice ? selectedValues(widget) : []
	const button = kind === "checkbox" || kind === "radio"
	// A button without a value (a cleared form) reads as Off, as viewers show it.
	const value = choice ? (selected[0] ?? "") : button ? widget.getValue() || "Off" : widget.getValue()
	const onState = button ? onStateOf(widget) : null

	return {
		widget: widget.getObject().asIndirect(),
		page,
		rect: rectOf(widget),
		name: widget.getName(),
		kind,
		label: widget.getLabel(),
		tooltip: stringOf(deref(fieldOf(widget.getObject())).get("TU")) ?? "",
		value,
		selected,
		onState,
		exportValue: button ? exportValueOf(widget, onState) : null,
		readOnly: widget.isReadOnly(),
		required: (flags & FF_REQUIRED) !== 0,
		password: kind === "text" && widget.isPassword(),
		multiline: kind === "text" && widget.isMultiline(),
		comb: kind === "text" && widget.isComb(),
		maxLength: kind === "text" ? Math.max(0, widget.getMaxLen()) : 0,
		multiSelect: kind === "list" && (flags & FF_MULTI_SELECT) !== 0,
		editable: kind === "combo" && (flags & FF_EDIT) !== 0,
		options: choice ? optionsOf(widget) : [],
		hidden: (widget.getFlags() & (FLAG_HIDDEN | FLAG_NO_VIEW)) !== 0
	}
}

// The page's form fields in widget order (the document's tab order on a page without /Tabs).
export function readPageFields(page: PDFPage, pageIndex: number): PdfFormField[] {
	return page.getWidgets().map(widget => describeWidget(widget, pageIndex))
}

export function findWidget(page: PDFPage, objectNumber: number): PDFWidget | null {
	return page.getWidgets().find(widget => widget.getObject().asIndirect() === objectNumber) ?? null
}

// The 0-based index of the page with a given object number. An edit session passes its own (PdfCommandContext.pageOf);
// without one, a map is built on the first lookup of a call.
export type PdfPageResolver = (pageObject: number) => number | undefined

export function resolverOf(document: PDFDocument, pageOf: PdfPageResolver | undefined): PdfPageResolver {
	if (pageOf !== undefined) return pageOf

	const pages = lazyPages(document)

	return pageObject => pages().get(pageObject)
}

// The page whose /Annots lists each annotation, by object number: where a widget is when its /P is missing or wrong
// (/P is optional, ISO 32000-1 Table 164). Built on the first lookup of a call, bounded.
export function lazyAnnotPages(document: PDFDocument): () => Map<number, number> {
	let pages: Map<number, number> | null = null

	return () => {
		if (pages === null) {
			const found = new Map<number, number>()
			const count = document.countPages()
			let scanned = 0

			for (let index = 0; index < count && scanned < MAX_FIELDS; index++) {
				const annots = deref(ref(document.findPage(index), "Annots"))

				if (!annots.isArray()) continue

				for (let at = 0; at < annots.length && scanned < MAX_FIELDS; at++, scanned++) {
					const entry = annots.get(at)

					if (entry.isIndirect() && !found.has(entry.asIndirect())) found.set(entry.asIndirect(), index)
				}
			}

			pages = found
		}

		return pages
	}
}

// Regenerates the appearance of every widget of `widget`'s field (a text field's in its format action's text); the
// pages touched, `pageIndex0` first.
export function refreshField(
	document: PDFDocument,
	page: PDFPage,
	pageIndex0: number,
	widget: PDFWidget,
	pageOf: PdfPageResolver
): number[] {
	const pages = new FormPages(document, pageOf, { page, index: pageIndex0 })

	try {
		return redrawField(document, { widget, index: pageIndex0 }, pages)
	} finally {
		pages.close()
	}
}

// Text clipped to the field's maximum length (code points, so a surrogate pair is never split); a single-line field
// keeps its first line.
export function clipFieldText(field: Pick<PdfFormField, "maxLength" | "multiline">, text: string): string {
	const single = field.multiline ? text.replace(/\r\n?/gu, "\n") : (text.split(/\r\n?|\n/u)[0] ?? "")

	if (field.maxLength <= 0) return single

	return [...single].slice(0, field.maxLength).join("")
}

function setChoice(document: PDFDocument, widget: PDFWidget, field: PdfFormField, values: readonly string[]): void {
	const allowed = new Set(field.options.map(option => option.value))
	const wanted = field.multiSelect ? [...new Set(values)] : values.slice(0, 1)

	if (!field.editable && wanted.some(value => !allowed.has(value))) throw new PdfFieldError("notAnOption")

	if (!field.multiSelect) {
		widget.setChoiceValue(wanted[0] ?? "")

		return
	}

	// MuPDF sets one value only: a multiple selection is written as the /V array, with /I listing the chosen option
	// indices in ascending order (PDF 32000-1 §12.7.4.4) so other viewers highlight the same options.
	const target = deref(fieldOf(widget.getObject()))
	const ordered = field.options.map((option, index) => ({ option, index })).filter(entry => wanted.includes(entry.option.value))

	if (ordered.length === 0) {
		target.delete("V")
		target.delete("I")

		return
	}

	const valueArray = document.newArray()
	const indexArray = document.newArray()

	for (const entry of ordered) {
		valueArray.push(document.newString(entry.option.value))
		indexArray.push(entry.index)
	}

	target.put("V", ordered.length === 1 ? document.newString(ordered[0]?.option.value ?? "") : valueArray)
	target.put("I", indexArray)
}

// Sets one field from one of its widgets. Refuses (PdfFieldError, nothing changed) a read-only field, a password
// field, a value of the wrong kind and, for a combo that is not editable or a list, a value that is not an option. Text is clipped
// to the field's maximum length. Returns the pages whose appearance changed.
export function setFieldValue(
	document: PDFDocument,
	page: PDFPage,
	pageIndex0: number,
	widgetObject: number,
	value: PdfFieldValue,
	pageOf?: PdfPageResolver
): number[] {
	const widget = findWidget(page, widgetObject)

	if (widget === null) throw new PdfFieldError("notFound")

	const field = describeWidget(widget, pageIndex0)

	if (field.readOnly) throw new PdfFieldError("readOnly")
	if (field.password) throw new PdfFieldError("password")

	switch (value.kind) {
		case "text": {
			if (field.kind === "text") {
				const target = fieldOf(widget.getObject())
				const pages = new FormPages(document, pageOf, { page, index: pageIndex0 })

				try {
					const text = committedText(target, clipFieldText(field, value.text), pages.scripts)

					if (text === null) throw new PdfFieldError("invalid")

					return showTextValue(document, target, text, pages, { widget, index: pageIndex0 })
				} finally {
					pages.close()
				}
			}

			if (field.kind === "combo" && field.editable) widget.setChoiceValue(value.text)
			else throw new PdfFieldError("wrongKind")

			break
		}
		case "checkbox": {
			if (field.kind !== "checkbox") throw new PdfFieldError("wrongKind")

			// Check boxes sharing one name act as a group: this widget is checked when the field holds its on state.
			if ((field.value === field.onState) !== value.checked) widget.toggle()

			break
		}
		case "radio": {
			if (field.kind !== "radio") throw new PdfFieldError("wrongKind")
			if (field.value !== field.onState) widget.toggle()

			break
		}
		case "choice": {
			if (field.kind !== "combo" && field.kind !== "list") throw new PdfFieldError("wrongKind")

			setChoice(document, widget, field, value.values)

			break
		}
	}

	if (value.kind === "choice" || value.kind === "text") dropWidgetValues(document, fieldOf(widget.getObject()))

	return refreshField(document, page, pageIndex0, widget, resolverOf(document, pageOf))
}

// Every widget of the document's fields by page (from the AcroForm field tree; pages without fields are never
// loaded).
function widgetPages(document: PDFDocument, pageOf: PdfPageResolver): Map<number, Set<number>> {
	const fields = deref(document.getTrailer().get("Root", "AcroForm", "Fields"))
	const annotPages = lazyAnnotPages(document)
	const byPage = new Map<number, Set<number>>()
	const seen = new Set<number>()
	const visit = (node: PDFObject, depth: number): void => {
		if (depth > MAX_FIELD_DEPTH || seen.size > MAX_FIELDS) return
		if (node.isIndirect()) {
			if (seen.has(node.asIndirect())) return

			seen.add(node.asIndirect())
		}

		const dict = deref(node)
		const kids = deref(dict.get("Kids"))

		if (kids.isArray()) {
			for (let index = 0; index < kids.length; index++) visit(kids.get(index), depth + 1)

			return
		}

		if (!node.isIndirect()) return

		const pageObject = dict.get("P")
		const page = (pageObject.isIndirect() ? pageOf(pageObject.asIndirect()) : undefined) ?? annotPages().get(node.asIndirect())

		if (page !== undefined) {
			const set = byPage.get(page) ?? new Set<number>()

			set.add(node.asIndirect())
			byPage.set(page, set)
		}
	}

	if (fields.isArray()) for (let index = 0; index < fields.length; index++) visit(fields.get(index), 0)

	return byPage
}

// Whether a signature field is signed: its value, inheritable, is the signature dictionary.
function isSigned(field: PDFObject): boolean {
	const dict = deref(field)

	return fieldType(dict) === "Sig" && deref(dict.getInheritable("V")).isDictionary()
}

// Calls `visit` with every widget of the document's fields, by page. One page is open at a time: MuPDF looks at every
// open page on each update.
function eachWidget(document: PDFDocument, pageOf: PdfPageResolver, visit: (widget: PDFWidget, page: number) => void): void {
	const visitPages = (byPage: ReadonlyMap<number, ReadonlySet<number>>): number[] => {
		const missed: number[] = []

		for (const [index, widgets] of byPage) {
			const page = document.loadPage(index)
			const left = new Set(widgets)

			try {
				for (const widget of page.getWidgets()) if (left.delete(widget.getObject().asIndirect())) visit(widget, index)
			} finally {
				page.destroy()
			}

			missed.push(...left)
		}

		return missed
	}
	const missed = visitPages(widgetPages(document, pageOf))

	if (missed.length === 0) return

	// Widgets their /P puts on a page that does not list them.
	const annotPages = lazyAnnotPages(document)()
	const listed = new Map<number, Set<number>>()

	for (const number of missed) {
		const page = annotPages.get(number)

		if (page !== undefined) listed.set(page, (listed.get(page) ?? new Set<number>()).add(number))
	}

	visitPages(listed)
}

// Draws the widgets of `fields` from their values, where changed or where they show something else. Returns the pages
// drawn.
function drawFields(document: PDFDocument, pageOf: PdfPageResolver, fields: readonly FieldRecord[]): number[] {
	const scripts = new FormScripts()
	const byWidget = new Map<number, FieldDrawing | null>()
	const drawings: FieldDrawing[] = []
	const touched = new Set<number>()

	for (const { ref: field } of fields) {
		const drawing = fieldDrawing(field, scripts)

		for (const widget of siblingWidgets(field)) byWidget.set(widget, drawing)

		if (drawing !== null) drawings.push(drawing)
	}

	whileShown(document, drawings, showsOther, () => {
		eachWidget(document, pageOf, (widget, index) => {
			const drawing = byWidget.get(widget.getObject().asIndirect())

			if (drawing === undefined) return

			drawShown(document, widget, drawing)
			touched.add(index)
		})
	})

	return [...touched].sort((a, b) => a - b)
}

// Clear form: every field back to its default value (/DV, else empty), appearances regenerated (a default value in its
// format action's text). Signature fields and the fields `writable` refuses (a signature locks them) stay as they are,
// in a document that has a signed or a locked one. Returns the pages touched.
export function resetForm(
	document: PDFDocument,
	pageOf?: PdfPageResolver,
	writable: (fieldName: string) => boolean = () => true
): number[] {
	const all = collectFields(document).fields
	const guarded = all.some(field => isSigned(field.ref) || !writable(field.name))
	const fields = all.filter(field => fieldType(field.dict) !== "Sig" && writable(field.name))

	if (guarded) {
		const listed = document.newArray()

		for (const field of fields) listed.push(field.ref)

		if (listed.length === 0) return []

		document.resetForm(listed, false)
	}
	// No field list: every field (an empty list resets nothing).
	else document.resetForm(document.newNull(), true)

	return drawFields(document, resolverOf(document, pageOf), fields)
}

// Required fields without a value, for the warning on save (never a refusal). Fields that cannot be filled here
// (read-only, password, not drawn, signed, or refused by `writable`: a signature locks them) are left out.
export function missingRequiredFields(
	document: PDFDocument,
	pageOf?: PdfPageResolver,
	writable: (fieldName: string) => boolean = () => true
): PdfFormField[] {
	const missing: PdfFormField[] = []

	for (const [index] of [...widgetPages(document, resolverOf(document, pageOf))].sort((a, b) => a[0] - b[0])) {
		const page = document.loadPage(index)

		try {
			for (const widget of page.getWidgets()) {
				const field = describeWidget(widget, index)
				const empty = field.kind === "checkbox" || field.kind === "radio" ? field.value === "Off" : field.value === ""

				if (!field.required || !empty || field.readOnly || field.password || field.hidden) continue
				if (isSigned(fieldOf(widget.getObject())) || !writable(field.name)) continue
				if (missing.every(other => other.name !== field.name)) missing.push(field)
			}
		} finally {
			page.destroy()
		}
	}

	return missing
}
