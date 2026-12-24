import type * as Mupdf from "mupdf"
import {
	exportValueProblem,
	fieldNameBase,
	fieldNameProblem,
	numberedName,
	PDF_RADIO_EXPORT_BASE,
	type PdfDesignFieldKind,
	type PdfFieldProperties
} from "../../core/pdfedit/formDesign"
import type { PdfRect } from "../../core/pdfedit/state"
import { collectFields, deref, type FieldRecord, MAX_FIELD_DEPTH } from "./fields"
import {
	buttonOptions,
	describeWidget,
	fieldOf,
	findWidget,
	refreshField,
	resolverOf,
	siblingWidgets,
	widgetIndex,
	type PdfPageResolver
} from "./fillSign/fields"
import { redrawWidget } from "./fillSign/formScripts"
import { pdfXfaKind } from "./fillSign/forms"
import { pageRotation } from "./sign"

// Authoring a form's fields through MuPDF (ISO 32000-1 §12.7): adding text fields, check boxes, radio buttons,
// dropdowns and list boxes, changing a field's properties, moving, resizing and deleting its widget. A new field is
// its own widget (merged, §12.7.3.1), except a radio button, a kid widget of its group's field. MuPDF draws each
// widget's appearance; the form gets the default font resources other viewers draw a filled field with. A form with
// XFA is never changed here: the XFA would no longer describe the fields.

type PDFDocument = Mupdf.PDFDocument
type PDFObject = Mupdf.PDFObject
type PDFPage = Mupdf.PDFPage

const FF_READ_ONLY = 1 << 0
const FF_REQUIRED = 1 << 1
const FF_MULTILINE = 1 << 12
const FF_NO_TOGGLE_TO_OFF = 1 << 14
const FF_RADIO = 1 << 15
const FF_COMBO = 1 << 17
const FF_EDIT = 1 << 18
const FF_MULTI_SELECT = 1 << 21
// Annotation flags: Print.
const WIDGET_FLAGS = 4
// Helvetica at automatic size, black (§12.7.3.3).
const DEFAULT_APPEARANCE = "/Helv 0 Tf 0 g"
const BORDER_COLOR = [0.5, 0.5, 0.5] as const
// ZapfDingbats: a check mark (check box) and a filled circle (radio button), §12.5.6.19 /MK /CA.
const CHECK_CAPTION = "4"
const RADIO_CAPTION = "l"

export type PdfFormDesignRefusal = "notFound" | "xfa" | "badName" | "nameTaken" | "wrongKind" | "badExportValue" | "noGroup"

// A change refused: nothing changed.
export class PdfFormDesignError extends Error {
	override readonly name = "PdfFormDesignError"
	readonly reason: PdfFormDesignRefusal

	constructor(reason: PdfFormDesignRefusal) {
		super(`form field authoring refused: ${reason}`)
		this.reason = reason
	}
}

function refuse(reason: PdfFormDesignRefusal): never {
	throw new PdfFormDesignError(reason)
}

// Refuses a form that holds XFA.
export function refuseXfa(document: PDFDocument): void {
	if (pdfXfaKind(document) !== "none") refuse("xfa")
}

function fontDictionary(document: PDFDocument, baseFont: string, winAnsi: boolean): PDFObject {
	const font = document.newDictionary()

	font.put("Type", document.newName("Font"))
	font.put("Subtype", document.newName("Type1"))
	font.put("BaseFont", document.newName(baseFont))

	if (winAnsi) font.put("Encoding", document.newName("WinAnsiEncoding"))

	return document.addObject(font)
}

// The child dictionary at `key` of `parent`, made when missing.
function childDictionary(document: PDFDocument, parent: PDFObject, key: string): PDFObject {
	const existing = deref(parent.get(key))

	if (existing.isDictionary()) return existing

	const made = document.newDictionary()

	parent.put(key, made)

	return made
}

// The document's AcroForm (made when missing) with its field list, default appearance and the fonts it names: what a
// field added here relies on. Entries the form has are kept.
function ensureForm(document: PDFDocument): PDFObject {
	const root = deref(document.getTrailer().get("Root"))
	let acroForm = root.get("AcroForm")

	if (!deref(acroForm).isDictionary()) {
		acroForm = document.addObject(document.newDictionary())
		root.put("AcroForm", acroForm)
	}

	const form = deref(acroForm)

	if (!deref(form.get("Fields")).isArray()) form.put("Fields", document.newArray())
	if (!deref(form.get("DA")).isString()) form.put("DA", document.newString(DEFAULT_APPEARANCE))

	const fonts = childDictionary(document, childDictionary(document, form, "DR"), "Font")

	if (fonts.get("Helv").isNull()) fonts.put("Helv", fontDictionary(document, "Helvetica", true))
	if (fonts.get("ZaDb").isNull()) fonts.put("ZaDb", fontDictionary(document, "ZapfDingbats", false))

	return form
}

// The fully qualified names a form's fields take, and every name above one (its parts up to each period): a new name
// clashes with either. Each check is a lookup, so a run of additions stays linear.
export class PdfFormNames {
	private readonly names = new Set<string>()
	private readonly prefixes = new Set<string>()
	// The next number to try after a base ("Text" → 4 once "Text3" was given).
	private readonly next = new Map<string, number>()

	add(name: string): void {
		this.names.add(name)

		for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) this.prefixes.add(name.slice(0, dot))
	}

	// A terminal field's own name (it is above no other field).
	delete(name: string): void {
		this.names.delete(name)
	}

	clashes(full: string): boolean {
		return this.names.has(full) || this.prefixes.has(full)
	}

	// The first free `${base}${n}`, n from `from` (or past the last one this gave for `base`).
	numbered(base: string, from: number): string {
		let number = this.next.get(base) ?? from

		while (this.clashes(`${base}${String(number)}`)) number++

		this.next.set(base, number + 1)

		return `${base}${String(number)}`
	}
}

// Every name the form's fields take (terminal fields, the fields above them and their widgets' names).
export function formFieldNames(document: PDFDocument): PdfFormNames {
	const { fields, names } = collectFields(document)
	const taken = new PdfFormNames()

	for (const name of names.values()) taken.add(name)
	for (const field of fields) taken.add(field.name)

	return taken
}

function checkName(name: string): void {
	if (fieldNameProblem(name) !== null) refuse("badName")
}

function borderAndCaption(document: PDFDocument, object: PDFObject, rotation: number, caption: string | null): void {
	const characteristics = document.newDictionary()
	const border = document.newArray()

	for (const component of BORDER_COLOR) border.push(component)

	characteristics.put("BC", border)

	if (rotation !== 0) characteristics.put("R", rotation)
	if (caption !== null) characteristics.put("CA", document.newString(caption))

	object.put("MK", characteristics)

	const style = document.newDictionary()

	style.put("W", 1)
	style.put("S", document.newName("S"))
	object.put("BS", style)
}

// The on states (normal appearance names other than Off) a widget object has.
function onStates(widget: PDFObject): string[] {
	const normal = deref(deref(widget).get("AP", "N"))
	const states: string[] = []

	if (normal.isDictionary()) {
		normal.forEach((_value, key) => {
			if (typeof key === "string" && key !== "Off") states.push(key)
		})
	}

	return states
}

// Renames a button widget's on state `from` to `to` in its appearances, its appearance state and its field's value and
// default value (the one a form reset restores).
function renameOnState(document: PDFDocument, widget: PDFObject, from: string, to: string): void {
	const dict = deref(widget)

	for (const which of ["N", "D"]) {
		const states = deref(dict.get("AP", which))

		if (!states.isDictionary()) continue

		const appearance = states.get(from)

		if (appearance.isNull()) continue

		states.delete(from)
		states.put(to, appearance)
	}

	const state = deref(dict.get("AS"))

	if (state.isName() && state.asName() === from) dict.put("AS", document.newName(to))

	const field = deref(fieldOf(widget))

	for (const key of ["V", "DV"]) {
		const value = deref(field.get(key))

		if (value.isName() && value.asName() === from) field.put(key, document.newName(to))
	}
}

// The /Opt of button field `field` to change (ISO 32000-1 §12.7.4.2.4: one export value per widget in /Kids): its own
// array, else a copy of the one it inherits put on it (the field above keeps its own). Null without /Opt.
function ownButtonOptions(document: PDFDocument, field: PDFObject): PDFObject | null {
	const options = buttonOptions(field)

	if (options === null) return null

	const own = deref(deref(field).get("Opt"))

	if (own.isArray()) return own

	const copy = document.newArray()

	for (let index = 0; index < options.length; index++) copy.push(options.get(index))

	deref(field).put("Opt", copy)

	return copy
}

// Sets the /Opt entry of the widget at `index` of button field `field` to `value`. Entries missing before it (an /Opt
// shorter than /Kids) take their widgets' on states, which is what they export without one.
function putButtonOption(document: PDFDocument, field: PDFObject, index: number, value: string): void {
	const options = ownButtonOptions(document, field)

	if (options === null || index < 0) return

	const kids = deref(deref(field).get("Kids"))

	while (options.length < index) {
		const kid = kids.isArray() && options.length < kids.length ? kids.get(options.length) : null

		options.push(document.newString((kid === null ? undefined : onStates(kid)[0]) ?? "Off"))
	}

	if (index < options.length) options.put(index, document.newString(value))
	else options.push(document.newString(value))
}

// Sets a button widget's states to off (a new check box or radio button starts unchosen).
function startOff(document: PDFDocument, widget: PDFObject): void {
	deref(widget).put("AS", document.newName("Off"))
}

export interface PdfAddField {
	readonly kind: PdfDesignFieldKind
	// Page space (MuPDF's: points, origin top left, y down).
	readonly rect: PdfRect
	// The new field's name; null: the next free "Text1", "Check Box1", ….
	readonly name: string | null
	// A radio button joins this group (a radio field's fully qualified name); null: a new group.
	readonly group: string | null
	// /TU; "" for none.
	readonly tooltip: string
}

// Field-level entries of a field dictionary (§12.7.3.1, §12.7.4.2.4) and the field's own triggers in /AA (§12.6.3).
const FIELD_KEYS = ["FT", "T", "TU", "TM", "Ff", "V", "DV", "Opt"] as const
const FIELD_TRIGGERS = ["K", "F", "V", "C"] as const

// Replaces the reference to object `from` in array `list` with `to`, where there is one.
function replaceReference(list: PDFObject, from: number, to: PDFObject): void {
	const array = deref(list)

	if (!array.isArray()) return

	for (let index = 0; index < array.length; index++) {
		const entry = array.get(index)

		if (entry.isIndirect() && entry.asIndirect() === from) {
			array.put(index, to)

			return
		}
	}
}

// Splits a field that is its own widget (merged) into a field and one kid widget: a new field object takes its
// field entries and the slot the tree lists it in; the widget stays where its page has it. The new field.
function splitMergedField(document: PDFDocument, record: FieldRecord): PDFObject {
	const widgetRef = record.ref
	const listed = record.listing.get(record.index)

	// A merged widget is an annotation, an indirect object; a direct one cannot be split. The slot is checked before
	// anything moves, and /Parent must be an indirect reference.
	if (!widgetRef.isIndirect() || !listed.isIndirect() || listed.asIndirect() !== widgetRef.asIndirect()) refuse("noGroup")
	if (record.above !== null && !record.above.isIndirect()) refuse("noGroup")

	const widget = deref(widgetRef)
	const number = widgetRef.asIndirect()
	const field = document.addObject(document.newDictionary())

	for (const key of FIELD_KEYS) {
		const value = widget.get(key)

		if (value.isNull()) continue

		field.put(key, value)
		widget.delete(key)
	}

	const actions = deref(widget.get("AA"))

	if (actions.isDictionary()) {
		const moved = document.newDictionary()
		let any = false

		for (const trigger of FIELD_TRIGGERS) {
			const action = actions.get(trigger)

			if (action.isNull()) continue

			moved.put(trigger, action)
			actions.delete(trigger)
			any = true
		}

		if (any) field.put("AA", moved)
	}

	// The field takes the slot the walk found it in, under the field the walk came from (a stray /Parent of the
	// widget's own is not trusted).
	record.listing.put(record.index, field)

	if (record.above !== null) field.put("Parent", record.above)

	const form = deref(document.getTrailer().get("Root", "AcroForm"))

	if (form.isDictionary()) replaceReference(form.get("CO"), number, field)

	const kids = document.newArray()

	kids.push(widgetRef)
	field.put("Kids", kids)
	widget.put("Parent", field)

	return field
}

// The radio field `group` names, to add a kid widget to; a radio field that is its own widget is split into a field
// and its widget first.
function findGroup(document: PDFDocument, group: string): PDFObject {
	const record = collectFields(document).fields.find(field => field.name === group)

	if (record === undefined) return refuse("noGroup")

	const flags = deref(record.dict.getInheritable("Ff"))
	const radio = record.type === "Btn" && flags.isNumber() && (flags.asNumber() & FF_RADIO) !== 0

	if (!radio) refuse("noGroup")
	if (deref(record.dict.get("Kids")).isArray()) return record.ref

	return splitMergedField(document, record)
}

// Adds one field with one widget on `page`; its widget's object number. `taken`: the form's names (formFieldNames),
// read once for a run of additions and kept current by each. One journal operation is the caller's.
export function addFormField(
	document: PDFDocument,
	page: PDFPage,
	request: PdfAddField,
	taken: PdfFormNames = formFieldNames(document)
): number {
	refuseXfa(document)

	const joining = request.kind === "radio" && request.group !== null ? findGroup(document, request.group) : null
	const name = joining !== null ? null : (request.name ?? taken.numbered(fieldNameBase(request.kind), 1))

	if (name !== null) {
		checkName(name)

		if (taken.clashes(name)) refuse("nameTaken")

		taken.add(name)
	}

	const form = ensureForm(document)
	const list = deref(form.get("Fields"))
	const rotation = pageRotation(page)
	const annotation = page.createAnnotation("Widget")
	const object = annotation.getObject()
	const button = request.kind === "checkbox" || request.kind === "radio"

	object.put("F", WIDGET_FLAGS)
	object.put("DA", document.newString(DEFAULT_APPEARANCE))
	borderAndCaption(
		document,
		object,
		rotation,
		request.kind === "checkbox" ? CHECK_CAPTION : request.kind === "radio" ? RADIO_CAPTION : null
	)

	if (request.kind === "radio") {
		let parent = joining

		if (parent === null) {
			parent = document.addObject(document.newDictionary())
			parent.put("FT", document.newName("Btn"))
			parent.put("Ff", FF_RADIO | FF_NO_TOGGLE_TO_OFF)
			parent.put("T", document.newString(name ?? ""))
			parent.put("Kids", document.newArray())
			parent.put("V", document.newName("Off"))

			if (request.tooltip.length > 0) parent.put("TU", document.newString(request.tooltip))

			list.push(parent)
		}

		deref(parent.get("Kids")).push(object)
		object.put("Parent", parent)
	} else {
		object.put("FT", document.newName(request.kind === "text" ? "Tx" : button ? "Btn" : "Ch"))
		object.put("T", document.newString(name ?? ""))

		if (request.kind === "combobox") object.put("Ff", FF_COMBO)
		if (request.kind === "combobox" || request.kind === "listbox") object.put("Opt", document.newArray())
		if (request.kind === "checkbox") object.put("V", document.newName("Off"))
		if (request.tooltip.length > 0) object.put("TU", document.newString(request.tooltip))

		list.push(object)
	}

	annotation.setRect([request.rect[0], request.rect[1], request.rect[2], request.rect[3]])
	annotation.update()

	if (request.kind === "radio") {
		// Each button of a group has its own on state ("Choice1", "Choice2", …).
		const own = object.asIndirect()
		const used = new Set<string>()

		for (const sibling of siblingWidgets(object)) {
			if (sibling !== own) for (const state of onStates(document.newIndirect(sibling))) used.add(state)
		}

		// With /Opt the siblings export their entries there (their on states may be indices): those are taken too.
		const options = joining === null ? null : buttonOptions(joining)

		if (options !== null) {
			for (let index = 0; index < options.length; index++) {
				const option = deref(options.get(index))

				if (option.isString()) used.add(option.asString())
			}
		}

		const [state] = onStates(object)

		const exported = numberedName(PDF_RADIO_EXPORT_BASE, used)

		if (state !== undefined) renameOnState(document, object, state, exported)

		// A group with /Opt gets an entry for its new button, in step with /Kids.
		if (joining !== null) putButtonOption(document, joining, widgetIndex(joining, own), exported)
	}

	if (button) startOff(document, object)

	return object.asIndirect()
}

// The fully qualified name of the field above `field`, or null at the top of the tree.
function parentName(field: PDFObject): string | null {
	const parts: string[] = []
	let current = deref(field).get("Parent")

	for (let depth = 0; depth < MAX_FIELD_DEPTH && deref(current).isDictionary(); depth++) {
		const partial = deref(deref(current).get("T"))

		if (partial.isString()) parts.unshift(partial.asString())

		current = deref(current).get("Parent")
	}

	return parts.length === 0 ? null : parts.join(".")
}

function optionArray(document: PDFDocument, options: NonNullable<PdfFieldProperties["options"]>): PDFObject {
	const array = document.newArray()

	for (const option of options) {
		if (option.value === option.label) {
			array.push(document.newString(option.value))
		} else {
			const pair = document.newArray()

			pair.push(document.newString(option.value))
			pair.push(document.newString(option.label))
			array.push(pair)
		}
	}

	return array
}

function withFlag(flags: number, flag: number, on: boolean | undefined): number {
	if (on === undefined) return flags

	return on ? flags | flag : flags & ~flag
}

// Changes the properties of the field `widget` belongs to (its export value: this widget's), and draws every widget
// of the field again; the pages touched. Properties a field of its kind does not have are refused, before anything
// changes.
export function updateFormField(
	document: PDFDocument,
	page: PDFPage,
	pageIndex: number,
	widgetObject: number,
	properties: PdfFieldProperties,
	pageOf?: PdfPageResolver
): number[] {
	refuseXfa(document)

	const widget = findWidget(page, widgetObject) ?? refuse("notFound")
	const described = describeWidget(widget, pageIndex)
	const kind = described.kind
	const choice = kind === "combo" || kind === "list"

	if ((properties.multiline !== undefined || properties.maxLength !== undefined) && kind !== "text") refuse("wrongKind")
	if (properties.options !== undefined && !choice) refuse("wrongKind")
	if (properties.editable !== undefined && kind !== "combo") refuse("wrongKind")
	if (properties.multiSelect !== undefined && kind !== "list") refuse("wrongKind")
	if (properties.exportValue !== undefined) {
		if ((kind !== "checkbox" && kind !== "radio") || described.onState === null || described.exportValue === null) refuse("wrongKind")
		if (exportValueProblem(properties.exportValue) !== null) refuse("badExportValue")
	}

	const fieldRef = fieldOf(widget.getObject())
	const field = deref(fieldRef)

	if (properties.name !== undefined) {
		checkName(properties.name)

		const above = parentName(fieldRef)
		const full = above === null ? properties.name : `${above}.${properties.name}`

		if (full !== described.name) {
			const taken = formFieldNames(document)

			taken.delete(described.name)

			if (taken.clashes(full)) refuse("nameTaken")

			field.put("T", document.newString(properties.name))
		}
	}

	if (properties.tooltip !== undefined) {
		if (properties.tooltip.length === 0) field.delete("TU")
		else field.put("TU", document.newString(properties.tooltip))
	}

	const flags = widget.getFieldFlags()
	let next = withFlag(flags, FF_REQUIRED, properties.required)

	next = withFlag(next, FF_READ_ONLY, properties.readOnly)
	next = withFlag(next, FF_MULTILINE, properties.multiline)
	next = withFlag(next, FF_EDIT, properties.editable)
	next = withFlag(next, FF_MULTI_SELECT, properties.multiSelect)

	if (next !== flags) field.put("Ff", next)

	// A single-choice list keeps one chosen value (§12.7.4.4: /V an array only with MultiSelect); the chosen indices
	// named several.
	if (properties.multiSelect === false) {
		const value = deref(field.get("V"))

		if (value.isArray()) {
			if (value.length > 0) field.put("V", value.get(0))
			else field.delete("V")

			field.delete("I")
		}
	}

	if (properties.maxLength !== undefined) {
		if (properties.maxLength > 0) field.put("MaxLen", properties.maxLength)
		else field.delete("MaxLen")
	}

	if (properties.options !== undefined) {
		const values = new Set(properties.options.map(option => option.value))
		const editable = properties.editable ?? described.editable

		field.put("Opt", optionArray(document, properties.options))
		// The chosen indices and the top index name the old list.
		field.delete("I")
		field.delete("TI")

		if (!editable && described.selected.some(value => !values.has(value))) field.delete("V")
	}

	if (
		properties.exportValue !== undefined &&
		described.onState !== null &&
		described.exportValue !== null &&
		properties.exportValue !== described.exportValue
	) {
		const own = widget.getObject().asIndirect()

		// With /Opt the export value is the widget's entry there (its on state may be an index): that entry changes.
		if (buttonOptions(fieldRef) !== null) putButtonOption(document, fieldRef, widgetIndex(fieldRef, own), properties.exportValue)
		else renameOnState(document, widget.getObject(), described.onState, properties.exportValue)
	}

	return refreshField(document, page, pageIndex, widget, resolverOf(document, pageOf))
}

// Moves or resizes a widget to `rect` (page space) and draws it again.
export function moveFormField(document: PDFDocument, page: PDFPage, widgetObject: number, rect: PdfRect): void {
	refuseXfa(document)

	const widget = findWidget(page, widgetObject) ?? refuse("notFound")

	widget.setRect([rect[0], rect[1], rect[2], rect[3]])
	redrawWidget(document, widget)
}

// A button field's widget at `index` of its /Kids is gone: its /Opt entry goes too, and the widgets after it, now one
// place earlier, take their new index as on state where their index was their on state (/2 becomes /1).
function dropButtonOption(document: PDFDocument, field: PDFObject, index: number): void {
	const options = ownButtonOptions(document, field)

	if (options !== null && index < options.length) options.delete(index)

	const kids = deref(deref(field).get("Kids"))

	if (!kids.isArray()) return

	for (let place = index; place < kids.length; place++) {
		const kid = kids.get(place)
		const was = String(place + 1)

		if (onStates(kid).includes(was)) renameOnState(document, kid, was, String(place))
	}
}

function removeReference(list: PDFObject, number: number): void {
	const array = deref(list)

	if (!array.isArray()) return

	for (let index = array.length - 1; index >= 0; index--) {
		const entry = array.get(index)

		if (entry.isIndirect() && entry.asIndirect() === number) array.delete(index)
	}
}

// Deletes a widget: off its page, out of its field's kids or the form's field list (MuPDF does this much), and the
// fields above it left without kids out of the tree and the calculation order too (a widget that is its own field
// leaves its parent field so). A radio group whose chosen button goes is left with none chosen.
export function deleteFormField(document: PDFDocument, page: PDFPage, widgetObject: number): void {
	refuseXfa(document)

	const widget = findWidget(page, widgetObject) ?? refuse("notFound")
	const object = widget.getObject()
	const merged = !deref(object).get("T").isNull()
	const parent = deref(object).get("Parent")
	const states = onStates(object)
	const form = deref(document.getTrailer().get("Root", "AcroForm"))
	// A kid widget's place among its field's widgets, which a button field's /Opt follows (read before MuPDF takes it
	// out of /Kids).
	const index = merged || !parent.isIndirect() || buttonOptions(parent) === null ? -1 : widgetIndex(parent, widgetObject)

	page.deleteAnnotation(widget)

	if (form.isDictionary()) {
		removeReference(form.get("Fields"), widgetObject)
		removeReference(form.get("CO"), widgetObject)
	}

	if (!parent.isIndirect()) return

	removeReference(deref(parent).get("Kids"), widgetObject)

	const remaining = deref(deref(parent).get("Kids"))

	// A merged widget's value and default value are its own (gone with it); a kid widget's are its field's.
	for (const key of merged ? [] : ["V", "DV"]) {
		const value = deref(deref(parent).get(key))

		if (!value.isName() || !states.includes(value.asName())) continue

		const kept = remaining.isArray()
			? Array.from({ length: remaining.length }, (_, index) => remaining.get(index)).some(kid =>
					onStates(kid).includes(value.asName())
				)
			: false

		if (!kept) deref(parent).put(key, document.newName("Off"))
	}

	if (index >= 0) dropButtonOption(document, parent, index)

	// Fields left without kids go, up the tree.
	let empty: PDFObject | null = parent

	for (let depth = 0; depth < MAX_FIELD_DEPTH && empty !== null && empty.isIndirect(); depth++) {
		const kids = deref(deref(empty).get("Kids"))

		if (kids.isArray() && kids.length > 0) break

		const number = empty.asIndirect()
		const above = deref(empty).get("Parent")

		if (form.isDictionary()) {
			removeReference(form.get("Fields"), number)
			removeReference(form.get("CO"), number)
		}

		if (above.isIndirect()) removeReference(deref(above).get("Kids"), number)

		empty = above.isIndirect() ? above : null
	}
}
