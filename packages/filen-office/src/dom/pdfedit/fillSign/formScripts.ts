import { Unzlib } from "fflate"
import type { PDFDocument, PDFObject, PDFPage, PDFWidget } from "mupdf"
import {
	calculateValues,
	commitFieldValue,
	formatFieldValue,
	parseFieldScript,
	type PdfFieldScript,
	type PdfScriptTrigger
} from "../../../core/pdfedit/formScripts"
import { collectFields, deref, fieldType, name, num, ref, text, type FieldRecord } from "../fields"
import {
	fieldOf,
	findWidget,
	lazyAnnotPages,
	optionsOf,
	resolverOf,
	selectedValues,
	siblingWidgets,
	type PdfFieldOption,
	type PdfPageResolver
} from "./fields"
import { copyDirect } from "../pages/ownCopies"
import { highlightOptions } from "./listBox"
import { drawWidget, isListBox, requestDrawing, withFieldEntries } from "./widgetFonts"

// A form's field actions that are standard AF helper calls (core/pdfedit/formScripts.ts), done through MuPDF
// without a script engine: a committed value checked by its keystroke and validate actions, a text field's appearance
// showing its format action's output while /V keeps the value itself (as form-filling readers write it), and the fields of the
// calculation order (/AcroForm /CO) recalculated after a change.

// A script longer than this, encoded or decoded, is never one helper call.
const MAX_SCRIPT_BYTES = 16_384
// Compressed bytes inflated per step, so inflating stops soon after the decoded bound.
const INFLATE_STEP = 1024
// Bound on the calculation order walked per change.
const MAX_CALCULATIONS = 10_000

const utf8 = new TextDecoder()

// A script stream's bytes: unfiltered, or one FlateDecode without parameters inflated no further than the bound; null
// for any other filter chain or an oversized script.
function streamBytes(stream: PDFObject): Uint8Array | null {
	const length = deref(ref(stream, "Length"))

	if (!length.isNumber() || length.asNumber() > MAX_SCRIPT_BYTES) return null

	const filter = deref(ref(stream, "Filter"))
	const single = filter.isArray() ? (filter.length === 1 ? name(filter.get(0)) : null) : filter.isNull() ? "" : name(filter)

	if (single === null || (single !== "" && single !== "FlateDecode") || !deref(ref(stream, "DecodeParms")).isNull()) return null

	const raw = stream.readRawStream().asUint8Array().slice()

	if (raw.length > MAX_SCRIPT_BYTES) return null
	if (single === "") return raw

	const decoded = new Uint8Array(MAX_SCRIPT_BYTES + 1)
	let written = 0
	const unzlib = new Unzlib(chunk => {
		const take = Math.min(chunk.length, decoded.length - written)

		decoded.set(chunk.subarray(0, take), written)
		written += take
	})

	try {
		for (let at = 0; at < raw.length && written <= MAX_SCRIPT_BYTES; at += INFLATE_STEP)
			unzlib.push(raw.subarray(at, at + INFLATE_STEP), at + INFLATE_STEP >= raw.length)
	} catch {
		return null
	}

	return written > MAX_SCRIPT_BYTES ? null : decoded.subarray(0, written)
}

// The JavaScript of an action dictionary; null for another kind of action, one that chains /Next, or an oversized one.
// Actions may share one script stream: its text is decoded once into `streams`, by object number.
function actionScript(action: PDFObject, streams: Map<number, string | null>): string | null {
	const dict = deref(action)

	if (!dict.isDictionary() || name(ref(dict, "S")) !== "JavaScript" || !deref(ref(dict, "Next")).isNull()) return null

	// A stream is read through its reference: MuPDF loads stream data by object number.
	const reference = ref(dict, "JS")
	const js = deref(reference)

	if (js.isString()) {
		const source = js.asString()

		return source.length > MAX_SCRIPT_BYTES ? null : source
	}

	if (!reference.isIndirect() || !reference.isStream()) return null

	const number = reference.asIndirect()
	const cached = streams.get(number)

	if (cached !== undefined) return cached

	const bytes = streamBytes(reference)
	const source = bytes === null ? null : utf8.decode(bytes)

	streams.set(number, source)

	return source
}

// The field actions one change reads, each read and parsed once: a calculation order may name a field many times, and
// fields may share one action.
export class FormScripts {
	private readonly streams = new Map<number, string | null>()
	private readonly fields = new Map<string, PdfFieldScript | null | undefined>()
	private readonly actions = new Map<string, PdfFieldScript | null>()

	// A field's action for `trigger`: undefined when it has none, null when it has one that is not a helper call.
	get(field: PDFObject, trigger: PdfScriptTrigger): PdfFieldScript | null | undefined {
		const number = num(field)

		if (number === null) return this.read(field, trigger)

		const key = `${String(number)}${trigger}`

		if (this.fields.has(key)) return this.fields.get(key)

		const script = this.read(field, trigger)

		this.fields.set(key, script)

		return script
	}

	private read(field: PDFObject, trigger: PdfScriptTrigger): PdfFieldScript | null | undefined {
		const action = ref(deref(field), "AA", trigger)

		if (deref(action).isNull()) return undefined

		const number = num(action)
		const key = number === null ? null : `${String(number)}${trigger}`
		const cached = key === null ? undefined : this.actions.get(key)

		if (cached !== undefined) return cached

		const source = actionScript(action, this.streams)
		const script = source === null ? null : parseFieldScript(source, trigger)

		if (key !== null) this.actions.set(key, script)

		return script
	}
}

const FF_MULTILINE = 1 << 12
const FF_COMB = 1 << 24

function numberOf(dict: PDFObject, key: string): number {
	const value = deref(dict.getInheritable(key))

	return value.isNumber() ? value.asNumber() : 0
}

// Whether a comb field, one cell to a character, has a cell for each of `text`: MuPDF leaves out the others.
function fitsComb(dict: PDFObject, text: string): boolean {
	const cells = numberOf(dict, "MaxLen")

	return (numberOf(dict, "Ff") & (FF_COMB | FF_MULTILINE)) !== FF_COMB || cells <= 0 || Array.from(text).length <= cells
}

// The text a text field's widgets show for `value`: its format action's output, else (none, or it does not fit) the value.
export function displayText(field: PDFObject, value: string, scripts: FormScripts): string {
	const format = scripts.get(field, "F")

	if (format === null || format === undefined) return value

	const formatted = formatFieldValue(format, value)

	return fitsComb(deref(field), formatted) ? formatted : value
}

// The value a text field stores when `value` is committed, or null when its keystroke or validate action refuses it.
export function committedText(field: PDFObject, value: string, scripts: FormScripts): string | null {
	return commitFieldValue(scripts.get(field, "K") ?? null, scripts.get(field, "V") ?? null, value)
}

export interface FormWidget {
	readonly widget: PDFWidget
	readonly index: number
}

// The pages a change loads, each once, closed together (MuPDF keeps a page open while a wrapper of it lives), and the
// field actions it reads.
export class FormPages {
	private readonly loaded = new Map<number, PDFPage>()
	private readonly document: PDFDocument
	private readonly annotPages: () => Map<number, number>
	readonly resolve: PdfPageResolver
	readonly scripts = new FormScripts()
	// The page the change came from, already open (never closed here).
	readonly current: { readonly page: PDFPage; readonly index: number } | undefined

	constructor(document: PDFDocument, pageOf: PdfPageResolver | undefined, current?: { readonly page: PDFPage; readonly index: number }) {
		this.document = document
		this.resolve = resolverOf(document, pageOf)
		this.annotPages = lazyAnnotPages(document)
		this.current = current
	}

	load(index: number): PDFPage {
		if (this.current?.index === index) return this.current.page

		const open = this.loaded.get(index)

		if (open !== undefined) return open

		const page = this.document.loadPage(index)

		this.loaded.set(index, page)

		return page
	}

	// A widget by object number, on the page its /P names, else (/P is optional and may be wrong) on the page whose
	// /Annots lists it.
	widget(number: number): FormWidget | null {
		const pageObject = ref(this.document.newIndirect(number).resolve(), "P")
		const named = pageObject.isIndirect() ? this.resolve(pageObject.asIndirect()) : undefined

		if (named !== undefined) {
			const widget = findWidget(this.load(named), number)

			if (widget !== null) return { widget, index: named }
		}

		const listed = this.annotPages().get(number)

		if (listed === undefined || listed === named) return null

		const widget = findWidget(this.load(listed), number)

		return widget === null ? null : { widget, index: listed }
	}

	close(): void {
		for (const page of this.loaded.values()) page.destroy()

		this.loaded.clear()
	}
}

export function fieldText(field: PDFObject): string {
	const value = deref(deref(field).getInheritable("V"))

	if (value.isString()) return value.asString()
	if (value.isName()) return value.asName()
	if (value.isArray() && value.length > 0) {
		const first = deref(value.get(0))

		return first.isString() ? first.asString() : ""
	}

	return ""
}

// The widgets of a field that are kids of it, as references: drawing one may give its number another dictionary.
function widgetKids(document: PDFDocument, field: PDFObject): PDFObject[] {
	const own = num(field)

	return siblingWidgets(field).flatMap(number => (number === own ? [] : [document.newIndirect(number)]))
}

// Takes the values a text or choice field's widgets hold themselves away (a reset gives them one where they repeat the
// default value): each would hide the field's.
export function dropWidgetValues(document: PDFDocument, field: PDFObject): void {
	for (const kid of widgetKids(document, field)) if (!ref(kid, "V").isNull()) deref(kid).delete("V")
}

// Stores `value` as a text field's value, every widget of it drawn with its display text: each widget's appearance is
// made from the display text, then /V is set to the value itself. `own`, a widget of the field already found, is drawn
// whatever its /P says. Returns the pages drawn.
export function showTextValue(document: PDFDocument, field: PDFObject, value: string, pages: FormPages, own?: FormWidget): number[] {
	const display = displayText(field, value, pages.scripts)
	const touched: number[] = []
	const ownNumber = own?.widget.getObject().asIndirect()

	dropWidgetValues(document, field)

	const draw = (found: FormWidget): void => {
		withFieldEntries(document, [found.widget.getObject()], false, () => {
			found.widget.setTextValue(display)
			drawWidget(document, found.widget, display)
		})

		if (!touched.includes(found.index)) touched.push(found.index)
	}

	if (own !== undefined) draw(own)

	for (const number of siblingWidgets(field)) {
		if (number === ownNumber) continue

		const found = pages.widget(number)

		if (found !== null) draw(found)
	}

	if (display !== value || touched.length === 0) deref(field).put("V", document.newString(value))

	return touched
}

// What the widgets of a text or choice field show for its value.
export interface FieldDrawing {
	readonly field: PDFObject
	readonly value: string
	// A text field's display text, the label of a combo box's option (MuPDF draws the value itself, the export value).
	readonly text: string
	// A list box: its chosen options are highlighted (MuPDF marks none).
	readonly list: boolean
}

// The label a choice field's /Opt gives for `value`, or null without one.
function optionLabel(dict: PDFObject, value: string): string | null {
	const options = deref(dict.getInheritable("Opt"))

	if (!options.isArray()) return null

	const count = options.length

	// One object read per pair: a page's fields may each list hundreds of options.
	for (let index = 0; index < count; index++) {
		const exported = ref(options, index, 0)

		if (exported.isNull()) {
			if (text(ref(options, index)) === value) return value
		} else if (exported.asString() === value) {
			const pair = ref(options, index)

			if (pair.length === 2) return text(ref(pair, 1))
		}
	}

	return null
}

// Null for a button or a signature.
export function fieldDrawing(field: PDFObject, scripts: FormScripts): FieldDrawing | null {
	const dict = deref(field)
	const type = fieldType(dict)
	const value = fieldText(field)

	if (type === "Tx") return { field, value, text: displayText(field, value, scripts), list: false }
	if (type !== "Ch") return null

	const list = isListBox(dict)

	return { field, value, text: list || value === "" ? value : (optionLabel(dict, value) ?? value), list }
}

// The options a list box's value names; one for a field of a single choice.
function chosenOptions(widget: PDFWidget, options: readonly PdfFieldOption[]): number[] {
	const values = new Set(selectedValues(widget))

	if (values.size === 1) {
		const [only] = values
		const index = options.findIndex(option => option.value === only)

		return index < 0 ? [] : [index]
	}

	return options.flatMap((option, index) => (values.has(option.value) ? [index] : []))
}

// Highlights a list box's chosen options in its just generated appearance, and has its /I, which other viewers
// highlight from, name them.
export function drawChosen(document: PDFDocument, widget: PDFWidget): void {
	const dict = deref(fieldOf(widget.getObject()))
	const options = optionsOf(widget)
	const chosen = chosenOptions(widget, options)

	highlightOptions(
		widget.getObject(),
		options.map(option => option.label),
		chosen
	)

	if (ref(dict, "I").isNull()) return

	if (chosen.length === 0) dict.delete("I")
	else {
		const indices = document.newArray()

		for (const index of chosen) indices.push(index)

		dict.put("I", indices)
	}
}

// Whether a field's widgets show something else than its value, which is all MuPDF draws.
export function showsOther({ value, text: shown, list }: FieldDrawing): boolean {
	return list || shown !== value
}

// Draws a widget holding what `drawing` shows, when it changed.
export function drawShown(document: PDFDocument, widget: PDFWidget, drawing: FieldDrawing | null): void {
	if (drawing === null) {
		widget.update()

		return
	}

	withFieldEntries(document, [widget.getObject()], drawing.list, () => {
		drawWidget(document, widget, drawing.text)

		if (drawing.list) drawChosen(document, widget)
	})
}

function restore(dict: PDFObject, key: string, value: PDFObject): void {
	if (value.isNull()) dict.delete(key)
	else dict.put(key, value)
}

// Runs `draw` while the widgets of `drawings` hold what MuPDF reads from them alone, and, of the fields `generated`
// picks, while the field holds the text its widgets show and all of them are to be generated: a form reset to that
// text. MuPDF generates a page's widgets together as it loads; asked for one by one, each costs a walk over all the edit
// changed so far.
export function whileShown(
	document: PDFDocument,
	drawings: readonly FieldDrawing[],
	generated: (drawing: FieldDrawing) => boolean,
	draw: () => void
): void {
	const listed = document.newArray()
	const texts: PDFObject[] = []
	const lists: PDFObject[] = []
	const kept: { readonly holder: PDFObject; readonly value: PDFObject; readonly initial: PDFObject }[] = []
	const hold = (holder: PDFObject, shown: PDFObject | null): void => {
		const dict = deref(holder)

		kept.push({ holder, value: ref(dict, "V"), initial: ref(dict, "DV") })

		if (shown === null) dict.delete("DV")
		else dict.put("DV", shown)
	}

	for (const drawing of drawings) {
		const { field, value, text: shown, list } = drawing
		const dict = deref(field)
		const kids = widgetKids(document, field)
		const widgets = list ? lists : texts

		widgets.push(field)

		for (const kid of kids) widgets.push(kid)

		if (!generated(drawing)) continue

		const held = dict.getInheritable("V")

		hold(field, shown !== value || held.isNull() ? document.newString(shown) : copyDirect(document, held))
		listed.push(field)

		// The reset goes down to the widgets: one with entries of its own takes the field's text, or keeps its other value.
		for (const kid of kids) {
			const own = ref(kid, "V")

			if (!own.isNull() || !ref(kid, "DV").isNull()) hold(kid, own.isNull() || fieldText(kid) === value ? null : own)
		}
	}

	try {
		if (listed.length > 0) document.resetForm(listed, false)

		withFieldEntries(document, texts, false, () => {
			withFieldEntries(document, lists, true, draw)
		})
	} finally {
		for (const { holder, value, initial } of kept) {
			const dict = deref(holder)

			restore(dict, "V", value)
			restore(dict, "DV", initial)
		}
	}
}

// Draws every widget of `own`'s field again from its value (a text field's in its format action's text): the pages
// drawn, `own`'s first.
export function redrawField(document: PDFDocument, own: FormWidget, pages: FormPages): number[] {
	const field = fieldOf(own.widget.getObject())
	const drawing = fieldDrawing(field, pages.scripts)
	// A choice field's options may have changed under the same value.
	const stale = (shown: FieldDrawing): boolean => showsOther(shown) || fieldType(deref(field)) === "Ch"
	const touched = [own.index]
	const ownNumber = own.widget.getObject().asIndirect()

	whileShown(document, drawing === null ? [] : [drawing], stale, () => {
		drawShown(document, own.widget, drawing)

		for (const number of siblingWidgets(own.widget.getObject())) {
			if (number === ownNumber) continue

			const found = pages.widget(number)

			if (found === null) continue

			drawShown(document, found.widget, drawing)

			if (!touched.includes(found.index)) touched.push(found.index)
		}
	})

	return touched
}

// Draws one widget again from its field's value (a text field's in its format action's text), its siblings left as they
// are: the text shown stands in for the value in the field's dictionary, since setting it through MuPDF would have the
// siblings drawn from it when their pages load.
export function redrawWidget(document: PDFDocument, widget: PDFWidget): void {
	const field = fieldOf(widget.getObject())
	const drawing = fieldDrawing(field, new FormScripts())
	const dict = deref(field)
	const stored = ref(dict, "V")
	const replaced = drawing !== null && drawing.text !== drawing.value

	if (replaced) dict.put("V", document.newString(drawing.text))
	if (drawing !== null && showsOther(drawing)) requestDrawing(widget)

	drawShown(document, widget, drawing)

	if (replaced) restore(deref(field), "V", stored)
}

// Bound on the source values one recalculation reads: past it, the rest of the calculation order is left as it is (the
// scripts notice says so, calculationsComplete).
const MAX_SOURCE_VALUES = 1_000_000

// The fields one recalculation reads, indexed once: by object number, by name, and in name order (the terminal fields
// under a name are one run of it). Values are read through each field's reference: a field written during the
// recalculation may be a new object by then.
class CalculationIndex {
	readonly byNumber: Map<number, FieldRecord>
	private readonly byName: Map<string, FieldRecord>
	private readonly sorted: FieldRecord[]
	private readonly runs = new Map<string, readonly [number, number]>()

	constructor(records: readonly FieldRecord[]) {
		this.byNumber = new Map(records.flatMap(record => (record.num === null ? [] : [[record.num, record] as const])))
		this.byName = new Map(records.map(record => [record.name, record] as const))
		this.sorted = [...records].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
	}

	// The first sorted record whose name is not below `bound`.
	private lowerBound(bound: string): number {
		let low = 0
		let high = this.sorted.length

		while (low < high) {
			const middle = (low + high) >>> 1

			if ((this.sorted[middle]?.name ?? "") < bound) low = middle + 1
			else high = middle
		}

		return low
	}

	// The terminal fields under a name: the sorted records from "name." up to, not including, "name/".
	private run(fieldName: string): readonly [number, number] {
		let run = this.runs.get(fieldName)

		if (run === undefined) {
			run = [this.lowerBound(`${fieldName}.`), this.lowerBound(`${fieldName}/`)]
			this.runs.set(fieldName, run)
		}

		return run
	}

	// How many values AFSimple_Calculate reads for one field name.
	count(fieldName: string): number {
		if (this.byName.has(fieldName)) return 1

		const [from, to] = this.run(fieldName)

		return to - from
	}

	// Appends the values AFSimple_Calculate reads for one field name to `out`: the field's own, or those of every
	// terminal field under it. Returns the count, or -1 (nothing appended) when it exceeds `limit`.
	read(fieldName: string, out: string[], limit: number): number {
		const exact = this.byName.get(fieldName)

		if (exact !== undefined) {
			if (limit < 1) return -1

			out.push(fieldText(exact.ref))

			return 1
		}

		const [from, to] = this.run(fieldName)

		if (to - from > limit) return -1

		for (let at = from; at < to; at++) {
			const record = this.sorted[at]

			if (record !== undefined) out.push(fieldText(record.ref))
		}

		return to - from
	}
}

// The calculation order (/AcroForm /CO), an ordered set: an object named again is not calculated again, so the writes
// and redraws of one recalculation are bounded by the fields it names.
function calculationOrder(document: PDFDocument): PDFObject | null {
	const order = deref(ref(document.getTrailer(), "Root", "AcroForm", "CO"))

	return order.isArray() && order.length > 0 ? order : null
}

// Whether a recalculation can always run the whole calculation order within its bounds: false when the order is longer
// than walked, or when the values its calculations read, each read again after every write, can exceed the bound.
export function calculationsComplete(document: PDFDocument, scripts: FormScripts = new FormScripts()): boolean {
	const order = calculationOrder(document)

	if (order === null) return true
	if (order.length > MAX_CALCULATIONS) return false

	let index: CalculationIndex | null = null
	const seen = new Set<number>()
	let cost = 0

	for (let position = 0; position < order.length; position++) {
		const entry = ref(order, position)
		const target = num(entry)

		if (target === null || seen.has(target)) continue

		seen.add(target)

		const script = scripts.get(entry, "C")

		if (script?.kind !== "calculate") continue

		index ??= new CalculationIndex(collectFields(document).fields)

		const record = index.byNumber.get(target)

		if (record === undefined || fieldType(record.dict) !== "Tx") continue

		// Each name costs one besides its values, as a recalculation charges it.
		for (const fieldName of script.fields) {
			cost += index.count(fieldName) + 1

			if (cost > MAX_SOURCE_VALUES) return false
		}
	}

	return true
}

// Recalculates the fields of the calculation order, in that order, whose calculate action is AFSimple_Calculate: a
// text field whose result differs from its value gets the result (its appearance formatted). Fields `writable` refuses
// (a signature locks them) keep their value. Returns the pages drawn, ascending.
export function recalculateForm(
	document: PDFDocument,
	pageOf?: PdfPageResolver,
	writable: (fieldName: string) => boolean = () => true
): number[] {
	const order = calculationOrder(document)

	if (order === null) return []

	let index: CalculationIndex | null = null
	const seen = new Set<number>()
	// Each calculation's inputs while no field has changed: fields may share one calculate action.
	const inputs = new Map<PdfFieldScript, string[]>()
	let budget = MAX_SOURCE_VALUES
	const pages = new FormPages(document, pageOf)
	const touched = new Set<number>()

	try {
		calculations: for (let position = 0; position < Math.min(order.length, MAX_CALCULATIONS); position++) {
			const entry = ref(order, position)
			const target = num(entry)

			if (target === null || seen.has(target)) continue

			seen.add(target)

			const script = pages.scripts.get(entry, "C")

			if (script?.kind !== "calculate") continue

			index ??= new CalculationIndex(collectFields(document).fields)

			const record = index.byNumber.get(target)

			if (record === undefined || fieldType(record.dict) !== "Tx" || !writable(record.name)) continue

			let values = inputs.get(script)

			if (values === undefined) {
				values = []

				for (const fieldName of script.fields) {
					// Each name costs one besides its values, so names matching no field are bounded too.
					const read = index.read(fieldName, values, budget - 1)

					if (read < 0) break calculations

					budget -= read + 1
				}

				inputs.set(script, values)
			}

			const result = calculateValues(script.op, values)

			if (result === fieldText(entry)) continue

			for (const page of showTextValue(document, entry, result, pages)) touched.add(page)

			inputs.clear()
		}
	} finally {
		pages.close()
	}

	return [...touched].sort((a, b) => a - b)
}
