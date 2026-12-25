import { partKey, relativeTarget } from "../../opc/partNames"
import type { Relationship } from "../../opc/relationships"
import { SHEET_ERROR_CODES, SHEET_MAX_COLS, SHEET_MAX_ROWS, SheetValueKind, type SheetId, type SheetRefusal } from "../../sheet/protocol"
import {
	defineSheetFeature,
	type SheetChangeSink,
	type SheetEditStep,
	type SheetHandled,
	type SheetReadContext
} from "../../sheet/registry"
import { DocumentFormulaHost, loadEngine, loadSpills } from "../../sheet/cf/host"
import { FormulaEvaluator, formulaSheets } from "../../sheet/cf/formula/evaluate"
import { FormulaError, arrayAt, isArray, isRef, toText, type FormulaRef, type Scalar } from "../../sheet/cf/formula/values"
import { MAX_LIST_ITEMS } from "../../sheet/dv/validate"
import { decodeUtf8, encodeUtf8, escapeAttribute, parseXml, XmlEditor, type Slicing, type XmlDocument } from "../../xml/index"
import { AnnotationWrites, freePartName, heldOrSource, partFolder, relationshipKind, VML_TYPE, vmlRelationship } from "../comments/parts"
import { annotationStore } from "../comments/store"
import { spareBlock } from "../comments/edit"
import type { VmlPart } from "../comments/vml"
import { setTypedCells } from "../edit/cells"
import type { XlsxDocument } from "../edit/document"
import type { XlsxSheetModel, XlsxWorkbookModel } from "../model/types"
import { RefRefused } from "../refs/catalogue"
import { refState } from "../refs/state"
import { namespacesOf } from "../write/namespaces"
import { EMU_PER_PX, type DrawingAnchor, type DrawingMarker } from "../drawings/anchor"
import { deleteObjects, moveObject, objectStamp } from "../drawings/edit"
import { anchorBox, axisPositions } from "../drawings/geometry"
import { coveringAnchor } from "../drawings/media"
import { FORM_CONTROL_MAX_LINES, FORM_CONTROL_MAX_VALUE } from "./limits"
import { drawingStore } from "../drawings/store"
import {
	controlShapeMarkup,
	controlShapeTypeMarkup,
	CONTROL_SHAPE_TYPE,
	holdsText,
	newControlVml,
	patchClientData,
	patchControlPart,
	setControlText,
	vmlPrefixes
} from "./markup"
import {
	controlRelationships,
	readControlPart,
	readVmlControls,
	vmlAnchorText,
	type ControlPart,
	type ControlProperties,
	type SheetFormControlKind,
	type VmlControl
} from "./read"

// Form controls on a worksheet: listed in the layout ("formControls") with their anchors and properties, their state
// read from their linked cells ("formControl.values": a check box's, an option button's, a list's or drop-down's
// selection, a spin button's or scroll bar's value, and a list's items from its input range), changed as Excel
// changes them (the linked cell written; a control without one keeps its own state), inserted, formatted (text,
// linked cell, input range, bounds), moved and deleted. A button runs nothing here. A save writes each linked
// control's stored state from its cell, as Excel keeps them equal. The sheet's legacy drawing holds the controls;
// one that does not read leaves them unlisted and their edits refused ("drawingUnavailable").

export type { SheetFormControlKind } from "./read"

declare module "../../sheet/protocol" {
	interface SheetCommandMap {
		// A control operated: a check box's state (0, 1, 2 mixed), an option button chosen (any value), a list's or
		// drop-down's item (1-based, 0 none), a spin button's or scroll bar's value. `stamp` names it as
		// listed, whatever its state is by now.
		"formControl.set": { readonly sheet: SheetId; readonly key: number; readonly stamp: string; readonly value: number }
		// A control of `kind` at `from`, of Excel's default size, showing `text` (a kind that shows text).
		"formControl.insert": {
			readonly sheet: SheetId
			readonly kind: SheetFormControlKind
			readonly from: DrawingMarker
			readonly text: string
		}
		// Format Control: what is given is set; a link or range of "" removes it.
		"formControl.format": {
			readonly sheet: SheetId
			readonly key: number
			readonly stamp: string
			readonly format: SheetFormControlFormat
		}
		// Moved or resized: a two-cell anchor.
		"formControl.move": { readonly sheet: SheetId; readonly key: number; readonly stamp: string; readonly anchor: DrawingAnchor }
		"formControl.delete": { readonly sheet: SheetId; readonly key: number; readonly stamp: string }
	}
	interface SheetQueryMap {
		"formControl.values": { request: { readonly sheet: SheetId }; result: SheetFormControlValues | null }
	}
	interface SheetLayoutExtensionMap {
		readonly formControls?: SheetFormControls
	}
}

export interface SheetFormControl {
	// Its place among the sheet's form controls (z-order); changes when controls are added or deleted.
	readonly key: number
	readonly stamp: string
	readonly kind: SheetFormControlKind
	readonly anchor: DrawingAnchor
	readonly text: string
	// The linked cell and input range as written.
	readonly link: string | null
	readonly range: string | null
	readonly min: number
	readonly max: number
	readonly step: number
	readonly page: number
	readonly horizontal: boolean
	readonly lines: number
	// A list box selecting more than one item: no cell is linked, it is not operated here.
	readonly multi: boolean
	readonly flat: boolean
	// The macro a button or shape runs when pressed, as written; null for none.
	readonly macro: string | null
	// Option buttons with the same group are one group (the group box holding them, or the sheet's: -1).
	readonly group: number
}

export interface SheetFormControls {
	readonly controls: readonly SheetFormControl[]
}

export interface SheetFormControlValue {
	readonly key: number
	// A check box's state (0, 1, 2 mixed), an option button's (0, 1), a list's or drop-down's item (1-based, 0
	// none), a spin button's or scroll bar's value.
	readonly value: number
	// A list's or drop-down's items as the grid shows them.
	readonly items?: readonly string[]
}

export interface SheetFormControlValues {
	readonly values: readonly SheetFormControlValue[]
}

export interface SheetFormControlFormat {
	readonly text?: string
	readonly link?: string
	readonly range?: string
	readonly min?: number
	readonly max?: number
	readonly step?: number
	readonly page?: number
	readonly lines?: number
}

const CONTROL_TYPE = "application/vnd.ms-excel.controlproperties+xml"

// The size Excel gives each kind it inserts, px at 100 %.
const SIZES: Readonly<Record<SheetFormControlKind, { readonly width: number; readonly height: number }>> = {
	checkBox: { width: 112, height: 20 },
	optionButton: { width: 112, height: 20 },
	dropDown: { width: 112, height: 20 },
	listBox: { width: 112, height: 80 },
	spinner: { width: 20, height: 40 },
	scrollBar: { width: 20, height: 100 },
	button: { width: 96, height: 28 },
	groupBox: { width: 160, height: 104 },
	label: { width: 72, height: 20 },
	editBox: { width: 112, height: 20 }
}

const UNAVAILABLE = (detail: string): { refused: SheetRefusal } => ({ refused: { reason: "drawingUnavailable", detail } })
const STALE: { refused: SheetRefusal } = { refused: { reason: "unsupported", detail: "object" } }
const ODS: { refused: SheetRefusal } = { refused: { reason: "unsupported", detail: "shapes" } }

interface Control {
	readonly vml: VmlControl
	readonly kind: SheetFormControlKind
	readonly properties: ControlProperties
	// Its control properties part, as the sheet's <controls> names it.
	readonly part: {
		readonly name: string
		readonly relationship: string
		readonly document: XmlDocument
		readonly record: ControlPart
	} | null
	readonly stamp: string
	readonly group: number
}

interface SheetControls {
	readonly vmlName: string
	readonly vml: VmlPart
	readonly list: readonly Control[]
	// The parts read for it, to tell when it is stale.
	readonly parts: readonly (Uint8Array | null | undefined)[]
	listed?: SheetFormControls
	groups?: ReadonlyMap<number, ButtonGroup>
}

// An option button group: its buttons in z-order and the cell they link (the first that names one).
interface ButtonGroup {
	readonly members: readonly Control[]
	readonly link: string | null
}

function hash(bytes: Uint8Array, seed: number): number {
	let value = seed

	for (const byte of bytes) value = Math.imul(value ^ byte, 0x01000193)

	return value >>> 0
}

// What holds a control's state: children of its shape's x:ClientData, attributes of its properties part (statePatches).
const STATE_ELEMENTS: ReadonlySet<string> = new Set(["Checked", "Sel", "Val"])
const STATE_ATTRIBUTES: ReadonlySet<string> = new Set(["checked", "sel", "val"])

// What a control is now but for its state, for a caller that names it by its place in z-order: FNV-1a of its shape's
// markup and its properties part. Operating it leaves the stamp, so what is asked for before that was answered holds.
function stampOf(document: XmlDocument, control: VmlControl, part: Control["part"]): string {
	let value = 0x811c9dc5
	let from = document.start(control.shape)

	for (let child = document.firstChildElement(control.clientData); child >= 0; child = document.nextSiblingElement(child)) {
		if (!STATE_ELEMENTS.has(document.localName(child))) continue

		value = hash(document.bytes.subarray(from, document.start(child)), value)
		from = document.end(child)
	}

	value = hash(document.bytes.subarray(from, document.end(control.shape)), value)

	if (part !== null) {
		const { root } = part.record

		for (const attribute of part.document.attributes(root))
			if (!STATE_ATTRIBUTES.has(attribute.name)) value = hash(encodeUtf8(`${attribute.name}="${attribute.value}"`), value)

		for (let child = part.document.firstChildElement(root); child >= 0; child = part.document.nextSiblingElement(child))
			value = hash(part.document.raw(child), value)
	}

	return `${String(control.key)}:${value.toString(16)}`
}

function sectionNames(workbook: XlsxWorkbookModel, model: XlsxSheetModel): string[] {
	const names = new Set<string>()
	const wanted = (name: string): boolean => {
		const local = name.slice(name.indexOf(":") + 1)

		return local === "controls" || local === "AlternateContent"
	}

	for (const section of model.sections) if (wanted(section.name)) names.add(section.name)
	for (const name of refState(workbook).heldSections(model)) if (wanted(name)) names.add(name)

	return [...names]
}

function sectionMarkups(workbook: XlsxWorkbookModel, model: XlsxSheetModel, name: string): readonly string[] {
	try {
		return refState(workbook).sectionMarkup(model, name)
	} catch (error) {
		if (error instanceof RefRefused) return []

		throw error
	}
}

// Rectangles in cell order (column or row, then the offset), for one control within a group box.
function inside(inner: DrawingAnchor | null, outer: DrawingAnchor | null): boolean {
	if (inner?.mode !== "twoCell" || outer?.mode !== "twoCell") return false

	const before = (a: DrawingMarker, b: DrawingMarker, axis: "row" | "col"): boolean =>
		axis === "row"
			? a.row < b.row || (a.row === b.row && a.rowOff <= b.rowOff)
			: a.col < b.col || (a.col === b.col && a.colOff <= b.colOff)

	return (
		before(outer.from, inner.from, "row") &&
		before(outer.from, inner.from, "col") &&
		before(inner.to, outer.to, "row") &&
		before(inner.to, outer.to, "col")
	)
}

function span(anchor: DrawingAnchor | null): number {
	return anchor?.mode === "twoCell" ? anchor.to.row - anchor.from.row + anchor.to.col - anchor.from.col : Number.POSITIVE_INFINITY
}

// Option buttons are grouped by the group box around them (the smallest), else they are the sheet's group.
function groupOf(control: VmlControl, boxes: readonly VmlControl[]): number {
	let best: VmlControl | null = null

	for (const box of boxes) if (inside(control.anchor, box.anchor) && (best === null || span(box.anchor) < span(best.anchor))) best = box

	return best === null ? -1 : best.key
}

class ControlStore {
	readonly workbook: XlsxWorkbookModel
	private readonly source = new Map<string, Uint8Array>()
	private readonly loads = new Map<SheetId, Promise<void>>()
	private readonly failures = new Map<string, string>()
	private readonly parsed = new WeakMap<Uint8Array, { document: XmlDocument; record: ControlPart | null }>()
	private readonly listed = new WeakMap<XmlDocument, SheetControls>()
	private readonly scanned = new Map<SheetId, { readonly key: string; readonly ids: ReadonlyMap<number, string> }>()

	constructor(workbook: XlsxWorkbookModel) {
		this.workbook = workbook
	}

	load(document: XlsxDocument, sheet: SheetId, slicing?: Slicing): Promise<void> {
		let load = this.loads.get(sheet)

		if (load === undefined) {
			load = this.read(document, sheet, slicing)
			this.loads.set(sheet, load)
		}

		return load
	}

	loaded(sheet: SheetId): boolean {
		return this.loads.has(sheet)
	}

	private async read(document: XlsxDocument, sheet: SheetId, slicing: Slicing | undefined): Promise<void> {
		const entry = this.workbook.sheet(sheet)

		if (entry === undefined || entry.kind !== "worksheet") return

		const annotations = annotationStore(this.workbook)

		await annotations.load(document, sheet, slicing)
		await document.ready(sheet, slicing)

		for (const relationship of annotations.relationships(sheet)) {
			if (relationship.external || relationship.partName === undefined || relationshipKind(relationship.type) !== "ctrlProp") continue

			const name = relationship.partName

			if (this.failures.has(partKey(name)) || heldOrSource(this.workbook, name, this.source) !== undefined) continue

			const part = this.workbook.parts.get(name)

			if (part?.source === null || part?.source === undefined) continue

			try {
				const bytes = await this.workbook.parts.read(name, slicing)

				this.source.set(partKey(name), bytes)
				this.part(bytes)
			} catch (error) {
				this.failures.set(partKey(name), `${name}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}

	private part(bytes: Uint8Array): { document: XmlDocument; record: ControlPart | null } {
		let found = this.parsed.get(bytes)

		if (found === undefined) {
			const document = parseXml(bytes)

			found = { document, record: readControlPart(document) }
			this.parsed.set(bytes, found)
		}

		return found
	}

	// Why the sheet's controls cannot be read or edited: its legacy drawing or a control properties part does not read.
	failure(sheet: SheetId): string | null {
		const annotations = annotationStore(this.workbook)
		const drawing = annotations.failure(sheet, "drawing")

		if (drawing !== null) return drawing

		for (const relationship of annotations.relationships(sheet)) {
			const failed = relationship.partName === undefined ? undefined : this.failures.get(partKey(relationship.partName))

			if (failed !== undefined) return failed
		}

		return null
	}

	bytes(name: string): Uint8Array | null | undefined {
		return heldOrSource(this.workbook, name, this.source)
	}

	// The sheet's form controls as its parts now are; null without any legacy drawing (or one that does not read).
	controls(sheet: SheetId): SheetControls | null {
		const entry = this.workbook.sheet(sheet)
		const model = entry?.model ?? null

		if (entry === undefined || model === null || !this.loaded(sheet)) return null

		const annotations = annotationStore(this.workbook)
		const vml = annotations.vmlOf(sheet)
		const vmlName = annotations.parts(sheet).vml

		if (vml === null || vmlName === null) return null

		// The control properties part of each shape, through the sheet's <controls> (scanned again only when they change).
		const markups: string[] = []

		for (const name of sectionNames(this.workbook, model)) markups.push(...sectionMarkups(this.workbook, model, name))

		const key = markups.join("\u0000")
		let scanned = this.scanned.get(sheet)

		if (scanned?.key !== key) {
			scanned = { key, ids: controlRelationships(markups) }
			this.scanned.set(sheet, scanned)
		}

		const relationships = new Map<string, Relationship>()

		for (const relationship of annotations.relationships(sheet))
			if (!relationships.has(relationship.id)) relationships.set(relationship.id, relationship)

		const partNames = new Map<number, { name: string; relationship: string }>()

		for (const [shape, id] of scanned.ids) {
			const relationship = relationships.get(id)

			if (relationship === undefined || relationship.external || relationship.partName === undefined) continue
			if (relationshipKind(relationship.type) !== "ctrlProp") continue

			partNames.set(shape, { name: relationship.partName, relationship: id })
		}

		const order = [...partNames.values()].map(part => this.bytes(part.name))
		const cached = this.listed.get(vml.document)

		if (
			cached !== undefined &&
			cached.vmlName === vmlName &&
			cached.parts.length === order.length &&
			cached.parts.every((bytes, k) => bytes === order[k])
		)
			return cached

		const records = readVmlControls(vml.document)
		const boxes = records.filter(record => record.kind === "groupBox")
		const list: Control[] = records.map(record => {
			const named = record.spid === null ? undefined : partNames.get(record.spid)
			const bytes = named === undefined ? undefined : this.bytes(named.name)
			let part: Control["part"] = null

			if (named !== undefined && bytes !== null && bytes !== undefined) {
				try {
					const read = this.part(bytes)

					if (read.record !== null) part = { ...named, document: read.document, record: read.record }
				} catch (error) {
					this.failures.set(partKey(named.name), `${named.name}: ${error instanceof Error ? error.message : String(error)}`)
				}
			}

			return {
				vml: record,
				kind: record.kind,
				properties: part === null ? record.properties : { ...record.properties, ...part.record.properties },
				part,
				stamp: stampOf(vml.document, record, part),
				group: record.kind === "optionButton" ? groupOf(record, boxes) : -1
			}
		})
		const result: SheetControls = { vmlName, vml, list, parts: order }

		this.listed.set(vml.document, result)

		return result
	}
}

const stores = new WeakMap<XlsxWorkbookModel, ControlStore>()

function controlStore(workbook: XlsxWorkbookModel): ControlStore {
	let store = stores.get(workbook)

	if (store === undefined) {
		store = new ControlStore(workbook)
		stores.set(workbook, store)
	}

	return store
}

function listing(controls: SheetControls): SheetFormControls {
	if (controls.listed !== undefined) return controls.listed

	const out: SheetFormControl[] = []

	for (const control of controls.list) {
		const anchor = control.vml.anchor

		if (anchor === null || control.vml.hidden) continue

		const p = control.properties

		out.push({
			key: control.vml.key,
			stamp: control.stamp,
			kind: control.kind,
			anchor,
			text: control.vml.text,
			link: p.link,
			range: p.range,
			min: p.min,
			max: p.max,
			step: p.step,
			page: p.page,
			horizontal: p.horizontal,
			lines: p.lines,
			multi: p.multi,
			flat: p.flat,
			macro: p.macro,
			group: control.group
		})
	}

	controls.listed = { controls: out }

	return controls.listed
}

// --- Linked cells ---

const hosts = new WeakMap<XlsxDocument, DocumentFormulaHost>()

function hostOf(document: XlsxDocument): DocumentFormulaHost {
	let host = hosts.get(document)

	if (host === undefined) {
		host = new DocumentFormulaHost(document)
		hosts.set(document, host)
	}

	return host
}

function formulaOf(text: string): string {
	const trimmed = text.trim()

	return trimmed.startsWith("=") ? trimmed.slice(1).trim() : trimmed
}

// The sheets a link or range reads, parsed first (and the engine, when only it calculates it).
async function readSheets(context: SheetReadContext<XlsxDocument>, sheet: SheetId, formula: string): Promise<void> {
	let read: ReturnType<typeof formulaSheets>

	try {
		read = formulaSheets(formulaOf(formula), sheet, hostOf(context.doc))
	} catch {
		return
	}

	if (read.engine) await loadEngine(context)
	if (read.spills) await loadSpills(context)

	for (const entry of context.doc.workbook.sheets) {
		if (entry.model !== null || entry.kind !== "worksheet") continue
		if (read.all || [...read.names].some(name => name.toUpperCase() === entry.name.toUpperCase()))
			await context.doc.ready(entry.id, context.slicing, context.signal)
	}
}

// The cells a link or range names, null when it names none here.
function refOf(document: XlsxDocument, sheet: SheetId, formula: string): FormulaRef | null {
	try {
		const value = new FormulaEvaluator(hostOf(document)).calculate(formulaOf(formula), {
			sheet,
			anchorRow: 0,
			anchorCol: 0,
			row: 0,
			col: 0
		})

		return isRef(value) ? value : null
	} catch {
		return null
	}
}

// A linked cell's value; undefined when there is none or it cannot be read.
function linkedValue(document: XlsxDocument, sheet: SheetId, link: string | null): Scalar | undefined {
	if (link === null) return undefined

	const ref = refOf(document, sheet, link)

	if (ref === null) return undefined

	try {
		return hostOf(document).value(ref.sheet, ref.startRow, ref.startCol)
	} catch {
		return undefined
	}
}

// A spin button's or scroll bar's value within its bounds (either way round).
function clampValue(bounds: { readonly min: number; readonly max: number }, value: number): number {
	return Math.max(Math.min(bounds.min, bounds.max), Math.min(Math.max(bounds.min, bounds.max), Math.trunc(value)))
}

// What a control shows for its linked cell's value (its own state where the cell says nothing it reads). `count` is a
// list's number of items, or the most a list holds when its input range does not read.
function shownValue(control: Control, linked: Scalar | undefined, count: number): number {
	const p = control.properties

	switch (control.kind) {
		case "checkBox":
			if (linked === undefined || typeof linked === "string") return p.checked
			if (linked === null) return 0
			if (linked instanceof FormulaError) return 2
			if (typeof linked === "boolean") return linked ? 1 : 0

			return linked === 0 ? 0 : 1
		case "dropDown":
		case "listBox": {
			if (p.multi) return p.selected
			if (linked === undefined || typeof linked === "string" || typeof linked === "boolean" || linked instanceof FormulaError)
				return p.selected
			if (linked === null) return 0

			const index = Math.trunc(linked)

			return index >= 1 && index <= count ? index : 0
		}
		case "spinner":
		case "scrollBar":
			return clampValue(
				p,
				linked === undefined || typeof linked === "string" || typeof linked === "boolean" || linked instanceof FormulaError
					? p.value
					: (linked ?? 0)
			)
		default:
			return 0
	}
}

// The sheet's option button groups, built once per listing.
function buttonGroups(controls: SheetControls): ReadonlyMap<number, ButtonGroup> {
	if (controls.groups !== undefined) return controls.groups

	const members = new Map<number, Control[]>()

	for (const control of controls.list) {
		if (control.kind !== "optionButton") continue

		const group = members.get(control.group)

		if (group === undefined) members.set(control.group, [control])
		else group.push(control)
	}

	const groups = new Map<number, ButtonGroup>()

	for (const [group, list] of members)
		groups.set(group, { members: list, link: list.find(member => member.properties.link !== null)?.properties.link ?? null })

	controls.groups = groups

	return groups
}

const NO_GROUP: ButtonGroup = { members: [], link: null }

function buttonGroup(controls: SheetControls, group: number): ButtonGroup {
	return buttonGroups(controls).get(group) ?? NO_GROUP
}

// Each option button's state: from the group's linked cell (the n-th button, 1-based), else its own.
function buttonStates(document: XlsxDocument, sheet: SheetId, controls: SheetControls): Map<number, number> {
	const states = new Map<number, number>()

	for (const { members, link } of buttonGroups(controls).values()) {
		const linked = linkedValue(document, sheet, link)
		const index = typeof linked === "number" ? Math.trunc(linked) : linked === null ? 0 : -1

		members.forEach((member, k) => {
			states.set(member.vml.key, index < 0 ? member.properties.checked : index === k + 1 ? 1 : 0)
		})
	}

	return states
}

// A list's items: the input range's cells as the grid shows them, row by row (as many as Excel lists at most);
// null without a range, or for one that does not read here (in another workbook, deleted).
function listItems(document: XlsxDocument, sheet: SheetId, range: string | null): string[] | null {
	if (range === null) return null

	let value

	try {
		value = new FormulaEvaluator(hostOf(document)).calculate(formulaOf(range), { sheet, anchorRow: 0, anchorCol: 0, row: 0, col: 0 })

		// An array's cells are calculated when first read.
		if (isArray(value)) arrayAt(value, 0, 0)
	} catch {
		return null
	}

	const items: string[] = []

	if (isRef(value)) {
		const rows = value.endRow - value.startRow + 1
		let used: number

		try {
			used = Math.max(0, hostOf(document).extent(value.sheet).rows - value.startRow)
		} catch {
			return null
		}

		// Every cell is an item, blank ones too; past the sheet's used rows they are blank without reading them.
		for (let r = 0; r < rows && items.length < MAX_LIST_ITEMS; r++)
			for (let c = value.startCol; c <= value.endCol && items.length < MAX_LIST_ITEMS; c++)
				items.push(r < used ? document.cellView(value.sheet, value.startRow + r, c).text : "")

		return items
	}

	if (!isArray(value)) return null

	for (let r = 0; r < value.rows && items.length < MAX_LIST_ITEMS; r++)
		for (let c = 0; c < value.cols && items.length < MAX_LIST_ITEMS; c++) {
			const text = toText(arrayAt(value, r, c))

			items.push(text instanceof FormulaError ? text.code : text)
		}

	return items
}

const NO_ITEMS: readonly string[] = []

const valuesCache = new WeakMap<SheetControls, { readonly edited: number; readonly result: SheetFormControlValues }>()
// The items each input range last listed (by sheet and range), kept when they come out the same.
const itemsHeld = new WeakMap<XlsxDocument, Map<string, readonly string[]>>()

// The sheets every link and input range reads, each formula once.
async function readControlSheets(context: SheetReadContext<XlsxDocument>, sheet: SheetId, controls: SheetControls): Promise<void> {
	const formulas = new Set<string>()

	for (const control of controls.list)
		for (const formula of [control.properties.link, control.properties.range]) if (formula !== null) formulas.add(formula)

	for (const formula of formulas) await readSheets(context, sheet, formula)
}

function sameItems(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false

	for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false

	return true
}

async function controlValues(context: SheetReadContext<XlsxDocument>, sheet: SheetId): Promise<SheetFormControlValues | null> {
	const store = controlStore(context.doc.workbook)

	await store.load(context.doc, sheet, context.slicing)

	const controls = store.controls(sheet)

	if (controls === null) return null

	const cached = valuesCache.get(controls)

	if (cached?.edited === context.edited) return cached.result

	await readControlSheets(context, sheet, controls)

	const document = context.doc
	const buttons = buttonStates(document, sheet, controls)
	const values: SheetFormControlValue[] = []
	let held = itemsHeld.get(document)

	if (held === undefined) {
		held = new Map()
		itemsHeld.set(document, held)
	}

	// Controls sharing an input range list it once.
	const listed = new Map<string, readonly string[] | null>()
	const itemsOf = (range: string | null): readonly string[] | null => {
		if (range === null) return null

		const id = `${String(sheet)}\u0000${range}`
		let items = listed.get(id)

		if (items === undefined) {
			const fresh = listItems(document, sheet, range)
			const before = held.get(id)

			items = before !== undefined && fresh !== null && sameItems(before, fresh) ? before : fresh
			listed.set(id, items)

			if (items === null) held.delete(id)
			else held.set(id, items)
		}

		return items
	}

	for (const control of controls.list) {
		if (control.vml.hidden || control.vml.anchor === null) continue

		const key = control.vml.key

		if (control.kind === "optionButton") {
			values.push({ key, value: buttons.get(key) ?? 0 })
			continue
		}

		const list = control.kind === "dropDown" || control.kind === "listBox"
		const items = list ? itemsOf(control.properties.range) : null
		const value = shownValue(control, linkedValue(document, sheet, control.properties.link), items?.length ?? MAX_LIST_ITEMS)

		values.push(list ? { key, value, items: items ?? NO_ITEMS } : { key, value })
	}

	// Ranges no control on the sheet lists any more are let go.
	const prefix = `${String(sheet)}\u0000`

	for (const id of held.keys()) if (id.startsWith(prefix) && !listed.has(id)) held.delete(id)

	const result: SheetFormControlValues = { values }

	valuesCache.set(controls, { edited: context.edited, result })

	return result
}

// --- Edits ---

interface Target {
	readonly model: XlsxSheetModel
	readonly part: string
	readonly controls: SheetControls
}

async function sheetTarget(document: XlsxDocument, sheet: SheetId): Promise<Target | { refused: SheetRefusal }> {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return { refused: { reason: "unsupported", detail: "sheet" } }
	if (document.workbook.format === "ods") return ODS

	const store = controlStore(document.workbook)

	try {
		await store.load(document, sheet)
	} catch (error) {
		return UNAVAILABLE(error instanceof Error ? error.message : String(error))
	}

	const failure = store.failure(sheet)

	if (failure !== null) return UNAVAILABLE(failure)

	const model = document.model(sheet)
	const controls = store.controls(sheet)

	if (model === null || controls === null) return STALE

	return { model, part: entry.part, controls }
}

async function controlTarget(
	document: XlsxDocument,
	sheet: SheetId,
	key: number,
	stamp: string
): Promise<(Target & { readonly control: Control }) | { refused: SheetRefusal }> {
	const target = await sheetTarget(document, sheet)

	if ("refused" in target) return target

	const control = target.controls.list[key]

	if (control === undefined || control.stamp !== stamp) return STALE

	return { ...target, control }
}

function report(sheet: SheetId): (changes: SheetChangeSink) => void {
	return changes => {
		changes.layout(sheet)
	}
}

// Several steps as one: undone last first.
function combined(steps: readonly SheetEditStep[]): SheetEditStep {
	return {
		bytes: steps.reduce((sum, step) => sum + step.bytes, 0),
		undo: async changes => {
			for (let k = steps.length - 1; k >= 0; k--) await steps[k]?.undo(changes)
		},
		redo: async changes => {
			for (const step of steps) await step.redo(changes)
		}
	}
}

// What a control's state is written as in its shape and in its properties part.
function statePatches(
	kind: SheetFormControlKind,
	value: number
): { readonly shape: ReadonlyMap<string, string | null>; readonly part: ReadonlyMap<string, string | null> } {
	switch (kind) {
		case "checkBox":
		case "optionButton":
			return {
				shape: new Map([["Checked", value === 0 ? null : String(value)]]),
				part: new Map([["checked", value === 1 ? "Checked" : value === 2 ? "Mixed" : null]])
			}
		case "dropDown":
		case "listBox":
			return { shape: new Map([["Sel", String(value)]]), part: new Map([["sel", String(value)]]) }
		default:
			return { shape: new Map([["Val", String(value)]]), part: new Map([["val", String(value)]]) }
	}
}

// Whether a control's shape and its properties part, which each hold its state, both hold `state`.
function holdsState(control: Control, state: number): boolean {
	const own = control.vml.properties
	const part = control.part?.record.properties
	const stored = (properties: Partial<ControlProperties>): number | undefined =>
		control.kind === "checkBox" || control.kind === "optionButton"
			? properties.checked
			: control.kind === "dropDown" || control.kind === "listBox"
				? properties.selected
				: properties.value

	return stored(own) === state && (part === undefined || (stored(part) ?? stored(own)) === state)
}

// Shapes and properties parts patched, each control's own patch; the parts' bytes, or null when nothing changed.
function patched(
	controls: SheetControls,
	patches: ReadonlyMap<
		Control,
		{
			readonly shape: ReadonlyMap<string, string | null>
			readonly part: ReadonlyMap<string, string | null>
			readonly text?: string
			readonly anchor?: string
		}
	>
): { vml: Uint8Array | null; parts: Map<string, Uint8Array> } {
	const editor = new XmlEditor(controls.vml.document)
	const parts = new Map<string, Uint8Array>()

	for (const [control, patch] of patches) {
		const shape = new Map(patch.shape)

		if (patch.anchor !== undefined) shape.set("Anchor", patch.anchor)

		patchClientData(controls.vml.document, editor, control.vml, shape)

		if (patch.text !== undefined) setControlText(controls.vml.document, editor, control.vml, patch.text)

		if (control.part !== null && patch.part.size > 0) {
			const partEditor = new XmlEditor(control.part.document)

			patchControlPart(partEditor, control.part.record.root, patch.part)

			if (partEditor.changed) parts.set(control.part.name, partEditor.serialize())
		}
	}

	return { vml: editor.changed ? editor.serialize() : null, parts }
}

function writePatched(writes: AnnotationWrites, controls: SheetControls, out: ReturnType<typeof patched>): boolean {
	if (out.vml !== null) writes.setPart(controls.vmlName, VML_TYPE, out.vml)

	for (const [name, bytes] of out.parts) writes.setPart(name, CONTROL_TYPE, bytes)

	return out.vml !== null || out.parts.size > 0
}

// A control's state as its linked cell holds it: a check box's TRUE, FALSE or #N/A (mixed), else a number.
function cellState(kind: SheetFormControlKind, value: number): readonly [kind: number, number: number] {
	if (kind !== "checkBox") return [SheetValueKind.NUMBER, value]

	return value === 2 ? [SheetValueKind.ERROR, SHEET_ERROR_CODES.get("#N/A") ?? 0] : [SheetValueKind.BOOLEAN, value]
}

async function setControl(
	context: SheetReadContext<XlsxDocument> & { readonly changes: SheetChangeSink },
	sheet: SheetId,
	key: number,
	stamp: string,
	value: number
): Promise<SheetHandled> {
	const document = context.doc
	const found = await controlTarget(document, sheet, key, stamp)

	if ("refused" in found) return found

	const { control, controls } = found
	const p = control.properties
	let next: number

	switch (control.kind) {
		case "checkBox":
			next = value === 2 ? 2 : value === 0 ? 0 : 1
			break
		case "optionButton":
			// Chosen (1), or cleared (0: no button of its group chosen).
			next = value === 0 ? 0 : 1
			break
		case "dropDown":
		case "listBox":
			if (p.multi) return { refused: { reason: "unsupported", detail: "object" } }

			next = Math.max(0, Math.trunc(value))
			break
		case "spinner":
		case "scrollBar":
			next = clampValue(p, value)
			break
		default:
			return { refused: { reason: "unsupported", detail: "object" } }
	}

	if (!Number.isFinite(next)) return { refused: { reason: "tooLarge" } }

	const group = control.kind === "optionButton" ? buttonGroup(controls, control.group) : null
	const members = group === null ? [control] : group.members
	const link = group === null ? p.link : group.link

	if (link !== null) await readSheets(context, sheet, link)

	// Clearing a button that is not chosen changes nothing.
	if (group !== null && next === 0 && buttonStates(document, sheet, controls).get(control.vml.key) !== 1) return null

	const cellValue = group === null ? next : next === 0 ? 0 : members.indexOf(control) + 1
	const ref = link === null ? null : refOf(document, sheet, link)

	// A linked control is its cell: the cell is written (the shape's state follows it at save), as a value rather than
	// an entry, which a cell formatted as Text would take as text.
	if (ref !== null) {
		const [kind, number] = cellState(control.kind, cellValue)

		return setTypedCells(
			document,
			ref.sheet,
			{
				rows: Uint32Array.of(ref.startRow),
				cols: Uint16Array.of(ref.startCol),
				kinds: Uint8Array.of(kind),
				numbers: Float64Array.of(number),
				strings: []
			},
			context.changes,
			context.slicing
		)
	}

	const patches = new Map<Control, { shape: ReadonlyMap<string, string | null>; part: ReadonlyMap<string, string | null> }>()

	if (group !== null && next === 1)
		for (const member of members) patches.set(member, statePatches("optionButton", member === control ? 1 : 0))
	else patches.set(control, statePatches(control.kind, next))

	const writes = new AnnotationWrites(document.workbook)

	if (!writePatched(writes, controls, patched(controls, patches))) return null

	const tell = report(sheet)

	tell(context.changes)

	return writes.step(tell)
}

// A formula a Format Control field holds: a reference (to one cell for a link), or null when it names none.
function validReference(document: XlsxDocument, sheet: SheetId, text: string, single: boolean): string | null {
	const formula = formulaOf(text)
	const ref = formula === "" ? null : refOf(document, sheet, formula)

	if (ref === null) return null
	if (single && (ref.startRow !== ref.endRow || ref.startCol !== ref.endCol)) return null

	return formula
}

// What the controls sharing `control`'s cell link (an option button's group, else itself) show from it, for a link
// about to be removed; none when it has no link or the link names no cell.
async function linkedStates(
	context: SheetReadContext<XlsxDocument>,
	sheet: SheetId,
	controls: SheetControls,
	control: Control
): Promise<Map<Control, number>> {
	const states = new Map<Control, number>()
	const p = control.properties
	const group = control.kind === "optionButton" ? buttonGroup(controls, control.group) : null
	const list = control.kind === "dropDown" || control.kind === "listBox"
	const link = group === null ? p.link : group.link

	if (link === null || (list && p.multi)) return states
	if (group === null && !list && control.kind !== "checkBox" && control.kind !== "spinner" && control.kind !== "scrollBar") return states

	await readSheets(context, sheet, link)

	if (list && p.range !== null) await readSheets(context, sheet, p.range)

	const linked = linkedValue(context.doc, sheet, link)

	if (linked === undefined) return states

	if (group === null) {
		states.set(control, shownValue(control, linked, list ? (listItems(context.doc, sheet, p.range)?.length ?? MAX_LIST_ITEMS) : 0))

		return states
	}

	const buttons = buttonStates(context.doc, sheet, controls)

	for (const member of group.members) states.set(member, buttons.get(member.vml.key) ?? member.properties.checked)

	return states
}

async function formatControl(
	context: SheetReadContext<XlsxDocument> & { readonly changes: SheetChangeSink },
	sheet: SheetId,
	key: number,
	stamp: string,
	format: SheetFormControlFormat
): Promise<SheetHandled> {
	const document = context.doc
	const found = await controlTarget(document, sheet, key, stamp)

	if ("refused" in found) return found

	const { control, controls } = found
	const shape = new Map<string, string | null>()
	const part = new Map<string, string | null>()
	const bounded = (value: number | undefined, low: number, high: number): boolean =>
		value === undefined || (Number.isInteger(value) && value >= low && value <= high)

	if (
		!bounded(format.min, 0, FORM_CONTROL_MAX_VALUE) ||
		!bounded(format.max, 0, FORM_CONTROL_MAX_VALUE) ||
		!bounded(format.step, 1, FORM_CONTROL_MAX_VALUE) ||
		!bounded(format.page, 1, FORM_CONTROL_MAX_VALUE) ||
		!bounded(format.lines, 1, FORM_CONTROL_MAX_LINES)
	)
		return { refused: { reason: "tooLarge" } }

	const min = format.min ?? control.properties.min
	const max = format.max ?? control.properties.max

	if ((control.kind === "spinner" || control.kind === "scrollBar") && min > max) return { refused: { reason: "tooLarge" } }

	let link: string | null | undefined
	// A removed link leaves what it showed as the controls' own state.
	let states: ReadonlyMap<Control, number> = new Map()

	if (format.link !== undefined) {
		if (formulaOf(format.link) === "") {
			link = null
			states = await linkedStates(context, sheet, controls, control)
		} else {
			await readSheets(context, sheet, format.link)
			link = validReference(document, sheet, format.link, true)

			if (link === null) return { refused: { reason: "formula", detail: "link" } }
		}

		shape.set("FmlaLink", link)
		part.set("fmlaLink", link)
	}

	if (format.range !== undefined) {
		let range: string | null = null

		if (formulaOf(format.range) !== "") {
			await readSheets(context, sheet, format.range)
			range = validReference(document, sheet, format.range, false)

			if (range === null) return { refused: { reason: "formula", detail: "range" } }
		}

		shape.set("FmlaRange", range)
		part.set("fmlaRange", range)
	}

	const numbers: readonly [keyof SheetFormControlFormat, string, string][] = [
		["min", "Min", "min"],
		["max", "Max", "max"],
		["step", "Inc", "inc"],
		["page", "Page", "page"],
		["lines", "DropLines", "dropLines"]
	]

	for (const [field, vml, attribute] of numbers) {
		const value = format[field]

		if (typeof value !== "number") continue

		shape.set(vml, String(value))
		part.set(attribute, String(value))
	}

	// New bounds take the value within them, as Excel keeps it; a linked cell keeps its own (shown clamped).
	let state = states.get(control)

	if ((control.kind === "spinner" || control.kind === "scrollBar") && (format.min !== undefined || format.max !== undefined))
		state = clampValue({ min, max }, state ?? control.properties.value)

	if (state !== undefined && !holdsState(control, state)) {
		const patch = statePatches(control.kind, state)

		for (const [name, value] of patch.shape) shape.set(name, value)
		for (const [name, value] of patch.part) part.set(name, value)
	}

	const text = format.text !== undefined && holdsText(control.kind) && format.text !== control.vml.text ? format.text : undefined

	if (text !== undefined && text.length > 32_767) return { refused: { reason: "tooLarge" } }

	const patches = new Map<
		Control,
		{ shape: ReadonlyMap<string, string | null>; part: ReadonlyMap<string, string | null>; text?: string }
	>()

	patches.set(control, { shape, part, ...(text === undefined ? {} : { text }) })

	// An option button's group shares its linked cell; Excel writes it on each.
	if (control.kind === "optionButton" && link !== undefined)
		for (const member of buttonGroup(controls, control.group).members) {
			if (member === control) continue

			const own = states.get(member)
			const patch = own === undefined || holdsState(member, own) ? null : statePatches("optionButton", own)

			patches.set(member, {
				shape: new Map([["FmlaLink", link], ...(patch?.shape ?? [])]),
				part: new Map([["fmlaLink", link], ...(patch?.part ?? [])])
			})
		}

	const writes = new AnnotationWrites(document.workbook)

	if (!writePatched(writes, controls, patched(controls, patches))) return null

	const tell = report(sheet)

	tell(context.changes)

	return writes.step(tell)
}

function validAnchor(anchor: DrawingAnchor): anchor is Extract<DrawingAnchor, { mode: "twoCell" }> {
	if (anchor.mode !== "twoCell") return false

	const marker = (m: DrawingMarker): boolean =>
		Number.isSafeInteger(m.row) &&
		Number.isSafeInteger(m.col) &&
		m.row >= 0 &&
		m.col >= 0 &&
		m.row < SHEET_MAX_ROWS &&
		m.col < SHEET_MAX_COLS &&
		Number.isFinite(m.rowOff) &&
		Number.isFinite(m.colOff) &&
		m.rowOff >= 0 &&
		m.colOff >= 0

	return marker(anchor.from) && marker(anchor.to)
}

// The drawing part's copy of a control (Office 2010's shape for it, which names it by a14:compatExt spid), with its
// key and stamp; null when it has none.
async function drawingCopy(
	document: XlsxDocument,
	sheet: SheetId,
	spid: number | null
): Promise<{ key: number; stamp: string; anchor: DrawingAnchor | null } | null> {
	if (spid === null) return null

	const store = drawingStore(document.workbook)

	try {
		await store.load(document, sheet)
	} catch {
		return null
	}

	const drawing = store.drawing(sheet)

	if (drawing === null) return null

	const pattern = new RegExp(`compatExt\\b[^>]*\\bspid\\s*=\\s*["']_x0000_s${String(spid)}["']`)

	for (const object of drawing.objects)
		if (pattern.test(decodeUtf8(drawing.document.raw(object.node))))
			return { key: object.key, stamp: objectStamp(drawing.document, object), anchor: object.anchor }

	return null
}

// The sheet's <controls> sections with a control's entry edited: moved (its anchor written again) or removed (with
// the mc:AlternateContent around it, and the whole section once it holds no control).
function editedSections(
	workbook: XlsxWorkbookModel,
	model: XlsxSheetModel,
	spid: number,
	edit: { readonly anchor: Extract<DrawingAnchor, { mode: "twoCell" }> } | { readonly remove: true }
): Map<string, string[]> {
	const out = new Map<string, string[]>()
	const marker = new RegExp(`\\bshapeId\\s*=\\s*["']${String(spid)}["']`)

	for (const name of sectionNames(workbook, model)) {
		const occurrences = sectionMarkups(workbook, model, name)
		let changed = false
		const next = occurrences.map(markup => {
			if (!marker.test(markup)) return markup

			const wrapped = parseXml(encodeUtf8(`<sections>${markup}</sections>`))
			const root = wrapped.documentElement()
			const editor = new XmlEditor(wrapped)
			let controls = 0
			let gone = false

			const visit = (node: number): void => {
				for (let child = wrapped.firstChildElement(node); child >= 0; child = wrapped.nextSiblingElement(child)) {
					const local = wrapped.localName(child)

					if (local !== "control") {
						visit(child)
						continue
					}

					if (wrapped.attribute(child, "shapeId") !== String(spid)) {
						controls++
						continue
					}

					if ("remove" in edit) {
						const parent = wrapped.parent(child)
						const outer = parent < 0 ? -1 : wrapped.parent(parent)
						const branch = parent >= 0 && (wrapped.localName(parent) === "Choice" || wrapped.localName(parent) === "Fallback")

						editor.remove(
							branch && outer >= 0 && wrapped.localName(outer) === "AlternateContent" && wrapped.parent(outer) !== root
								? outer
								: child
						)
						gone = true
						continue
					}

					const properties = wrapped.firstChildElement(child)

					for (let node2 = properties; node2 >= 0; node2 = wrapped.nextSiblingElement(node2)) {
						if (wrapped.localName(node2) !== "controlPr") continue

						for (let anchor = wrapped.firstChildElement(node2); anchor >= 0; anchor = wrapped.nextSiblingElement(anchor)) {
							if (wrapped.localName(anchor) !== "anchor") continue

							for (let end = wrapped.firstChildElement(anchor); end >= 0; end = wrapped.nextSiblingElement(end)) {
								const local2 = wrapped.localName(end)
								const at = local2 === "from" ? edit.anchor.from : local2 === "to" ? edit.anchor.to : null

								if (at === null) continue

								for (let part = wrapped.firstChildElement(end); part >= 0; part = wrapped.nextSiblingElement(part)) {
									const field = wrapped.localName(part)
									const value =
										field === "col" || field === "row" || field === "colOff" || field === "rowOff" ? at[field] : null

									if (value !== null) editor.setText(part, String(Math.round(value)))
								}
							}
						}
					}
				}
			}

			visit(root)

			if (!editor.changed) return markup

			changed = true

			// No control left: the whole section goes.
			if (gone && controls === 0) return ""

			const text = decodeUtf8(editor.serialize())

			return text.slice(text.indexOf("<sections>") + "<sections>".length, text.lastIndexOf("</sections>"))
		})

		if (changed)
			out.set(
				name,
				next.filter(markup => markup !== "")
			)
	}

	return out
}

// The direction a scroll bar takes from `anchor`, as Excel turns one by resizing it: along the longer side of its new
// box. Null when it keeps its own: only moved (within a pixel, offsets being rounded to them), or in a square or empty box.
function turned(document: XlsxDocument, sheet: SheetId, control: Control, anchor: DrawingAnchor): boolean | null {
	if (control.kind !== "scrollBar" || control.vml.anchor === null) return null

	const layout = document.layout(sheet)
	const rows = axisPositions(layout.rows)
	const cols = axisPositions(layout.cols)
	const was = anchorBox(control.vml.anchor, rows, cols)
	const { cx, cy } = anchorBox(anchor, rows, cols)

	if (cx === 0 || cy === 0 || cx === cy) return null
	if (Math.abs(cx - was.cx) <= EMU_PER_PX && Math.abs(cy - was.cy) <= EMU_PER_PX) return null

	return cx > cy === control.properties.horizontal ? null : cx > cy
}

async function moveControl(
	context: SheetReadContext<XlsxDocument> & { readonly changes: SheetChangeSink },
	sheet: SheetId,
	key: number,
	stamp: string,
	anchor: DrawingAnchor
): Promise<SheetHandled> {
	if (!validAnchor(anchor)) return { refused: { reason: "tooLarge", detail: "object" } }

	const document = context.doc
	const found = await controlTarget(document, sheet, key, stamp)

	if ("refused" in found) return found

	const { control, controls, model } = found
	const text = vmlAnchorText(anchor)

	if (text === null || control.vml.anchorNode < 0) return { refused: { reason: "unsupported", detail: "anchor" } }

	const copy = await drawingCopy(document, sheet, control.vml.spid)
	const writes = new AnnotationWrites(document.workbook)

	const shape = new Map<string, string | null>()
	const part = new Map<string, string | null>()
	const horizontal = turned(document, sheet, control, anchor)

	if (horizontal !== null) {
		shape.set("Horiz", horizontal ? "" : null)
		part.set("horiz", horizontal ? "1" : null)
	}

	writePatched(writes, controls, patched(controls, new Map([[control, { shape, part, anchor: text }]])))

	if (control.vml.spid !== null)
		for (const [name, occurrences] of editedSections(document.workbook, model, control.vml.spid, { anchor }))
			writes.setSection(model, name, occurrences)

	const tell = report(sheet)

	tell(context.changes)

	const steps: SheetEditStep[] = [writes.step(tell)]

	if (copy !== null && copy.anchor?.mode === "twoCell") {
		const moved = await moveObject(document, sheet, copy.key, copy.stamp, { ...anchor, editAs: copy.anchor.editAs }, context.changes)

		if (moved !== null && !("refused" in moved)) steps.push(moved)
	}

	return combined(steps)
}

async function deleteControl(
	context: SheetReadContext<XlsxDocument> & { readonly changes: SheetChangeSink },
	sheet: SheetId,
	key: number,
	stamp: string
): Promise<SheetHandled> {
	const document = context.doc
	const found = await controlTarget(document, sheet, key, stamp)

	if ("refused" in found) return found

	const { control, controls, model, part } = found
	const copy = await drawingCopy(document, sheet, control.vml.spid)
	const writes = new AnnotationWrites(document.workbook)
	const editor = new XmlEditor(controls.vml.document)

	editor.remove(control.vml.shape)
	writes.setPart(controls.vmlName, VML_TYPE, editor.serialize())

	if (control.vml.spid !== null)
		for (const [name, occurrences] of editedSections(document.workbook, model, control.vml.spid, { remove: true }))
			writes.setSection(model, name, occurrences)

	if (control.part !== null) {
		writes.removeRelationship(part, control.part.relationship)
		writes.removePart(control.part.name, CONTROL_TYPE)
	}

	const tell = report(sheet)

	tell(context.changes)

	const steps: SheetEditStep[] = [writes.step(tell)]

	if (copy !== null) {
		const removed = await deleteObjects(document, sheet, [{ key: copy.key, stamp: copy.stamp }], context.changes)

		if (removed !== null && !("refused" in removed)) steps.push(removed)
	}

	return combined(steps)
}

// The default name Excel gives each kind ("Check Box 1"), for the text a caller leaves empty.
const NAMES: Readonly<Record<SheetFormControlKind, string>> = {
	checkBox: "Check Box",
	optionButton: "Option Button",
	dropDown: "Drop Down",
	listBox: "List Box",
	spinner: "Spinner",
	scrollBar: "Scroll Bar",
	button: "Button",
	groupBox: "Group Box",
	label: "Label",
	editBox: "Edit Box"
}

async function insertControl(
	context: SheetReadContext<XlsxDocument> & { readonly changes: SheetChangeSink },
	sheet: SheetId,
	kind: SheetFormControlKind,
	from: DrawingMarker,
	text: string
): Promise<SheetHandled> {
	if (!(kind in SIZES) || kind === "editBox") return { refused: { reason: "unsupported", detail: "object" } }
	if (!validAnchor({ mode: "twoCell", editAs: "twoCell", from, to: from })) return { refused: { reason: "tooLarge", detail: "object" } }
	if (text.length > 32_767) return { refused: { reason: "tooLarge" } }

	const document = context.doc
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return { refused: { reason: "unsupported", detail: "sheet" } }
	if (document.workbook.format === "ods") return ODS

	const store = controlStore(document.workbook)

	try {
		await store.load(document, sheet)
	} catch (error) {
		return UNAVAILABLE(error instanceof Error ? error.message : String(error))
	}

	const failure = store.failure(sheet)

	if (failure !== null) return UNAVAILABLE(failure)

	const model = document.model(sheet)

	if (model === null) return { refused: { reason: "unsupported", detail: "sheet" } }

	const size = SIZES[kind]
	const anchor = coveringAnchor(document, sheet, { ...from, rowOff: 0, colOff: 0 }, size.width * EMU_PER_PX, size.height * EMU_PER_PX)
	const anchorText = vmlAnchorText(anchor) ?? ""
	const workbook = document.workbook
	const annotations = annotationStore(workbook)
	const parts = annotations.parts(sheet)
	const controls = store.controls(sheet)
	const number = (controls?.list.filter(control => control.kind === kind).length ?? 0) + 1
	const shown = holdsText(kind) ? (text === "" ? `${NAMES[kind]} ${String(number)}` : text) : ""
	const points = { width: size.width * 0.75, height: size.height * 0.75 }
	const writes = new AnnotationWrites(workbook)

	if (parts.vml === null) {
		if (parts.vmlRelationship !== null) return UNAVAILABLE("legacy drawing")

		const name = freePartName(workbook, n => `${partFolder(workbook)}drawings/vmlDrawing${String(n)}.vml`)
		const block = await spareBlock(annotations, workbook)
		const relationship = writes.addRelationship(entry.part, {
			type: vmlRelationship(workbook),
			target: relativeTarget(entry.part, name)
		})
		const p = model.prefix === "" ? "" : `${model.prefix}:`

		writes.setPart(
			name,
			VML_TYPE,
			newControlVml(block, (prefixes, id) => controlShapeMarkup(prefixes, id, 1, kind, anchorText, points, shown))
		)
		writes.setSection(model, "legacyDrawing", [
			`<${p}legacyDrawing xmlns:r="${namespacesOf(workbook.strict).relationships}" r:id="${escapeAttribute(relationship.id)}"/>`
		])
	} else {
		const vml = annotations.vmlOf(sheet)

		if (vml === null || vml.idmap < 0) return UNAVAILABLE("legacy drawing")

		let blocks = vml.blocks
		let id = freeId(vml, blocks)
		const editor = new XmlEditor(vml.document)

		if (id === null) {
			blocks = [...blocks, await spareBlock(annotations, workbook)]
			id = freeId(vml, blocks)

			if (id === null) return UNAVAILABLE("legacy drawing")

			editor.setAttribute(vml.idmap, "data", blocks.join(","))
		}

		const p = vmlPrefixes(vml.v, vml.o, vml.x)
		const typed = new RegExp(`["']${CONTROL_SHAPE_TYPE}["']`).test(decodeUtf8(vml.document.bytes))

		editor.append(
			vml.document.documentElement(),
			`${typed ? "" : controlShapeTypeMarkup(p)}${controlShapeMarkup(p, id, vml.shapeCount + 1, kind, anchorText, points, shown)}`
		)
		writes.setPart(parts.vml, VML_TYPE, editor.serialize())
	}

	const tell = report(sheet)

	tell(context.changes)

	return writes.step(tell)
}

function freeId(part: VmlPart, blocks: readonly number[]): number | null {
	for (const block of blocks) for (let id = block * 1024 + 1; id < (block + 1) * 1024; id++) if (!part.ids.has(id)) return id

	return null
}

// --- Save ---

// At save: each linked control's own state written from its cell, for this save only (what the hook returns puts the
// parts back), so the file holds what Excel would.
async function syncOnSave(context: SheetReadContext<XlsxDocument>): Promise<() => void> {
	const document = context.doc
	const workbook = document.workbook
	const state = refState(workbook)
	const restores: { name: string; contentType: string; held: Uint8Array | undefined }[] = []
	const restore = (): void => {
		for (let k = restores.length - 1; k >= 0; k--) {
			const entry = restores[k]

			if (entry !== undefined) state.setPart(entry.name, entry.contentType, entry.held)
		}
	}

	if (workbook.format === "ods") return restore

	const annotations = annotationStore(workbook)
	const store = controlStore(workbook)

	try {
		for (const entry of workbook.sheets) {
			if (entry.kind !== "worksheet") continue

			// A sheet's parts are read for this only when its legacy drawing links a cell.
			if (!store.loaded(entry.id)) {
				await annotations.load(document, entry.id)

				const linked = annotations.relationships(entry.id).some(relationship => {
					if (relationship.external || relationship.partName === undefined) return false

					const kind = relationshipKind(relationship.type)

					if (kind === "ctrlProp") return true
					if (kind !== "vmlDrawing") return false

					const bytes = annotations.bytes(relationship.partName)

					return bytes !== null && bytes !== undefined && /FmlaLink/i.test(decodeUtf8(bytes))
				})

				if (!linked) continue
			}

			await store.load(document, entry.id)

			if (store.failure(entry.id) !== null) continue

			const controls = store.controls(entry.id)

			if (controls === null) continue

			await readControlSheets(context, entry.id, controls)

			const buttons = buttonStates(document, entry.id, controls)
			const groups = buttonGroups(controls)
			const counts = new Map<string, number>()
			const countOf = (range: string | null): number => {
				if (range === null) return MAX_LIST_ITEMS

				let count = counts.get(range)

				if (count === undefined) {
					count = listItems(document, entry.id, range)?.length ?? MAX_LIST_ITEMS
					counts.set(range, count)
				}

				return count
			}
			const patches = new Map<Control, { shape: ReadonlyMap<string, string | null>; part: ReadonlyMap<string, string | null> }>()

			for (const control of controls.list) {
				const p = control.properties
				let shown: number

				if (control.kind === "optionButton") {
					if ((groups.get(control.group)?.link ?? null) === null) continue

					shown = buttons.get(control.vml.key) ?? p.checked
				} else {
					if (p.link === null) continue

					const linked = linkedValue(document, entry.id, p.link)

					if (linked === undefined) continue

					const list = control.kind === "dropDown" || control.kind === "listBox"

					if (!list && control.kind !== "checkBox" && control.kind !== "spinner" && control.kind !== "scrollBar") continue

					shown = shownValue(control, linked, list ? countOf(p.range) : 0)
				}

				if (!holdsState(control, shown)) patches.set(control, statePatches(control.kind, shown))
			}

			if (patches.size === 0) continue

			const out = patched(controls, patches)
			const written: [string, string, Uint8Array][] = [
				...(out.vml === null ? [] : [[controls.vmlName, VML_TYPE, out.vml] as [string, string, Uint8Array]]),
				...[...out.parts].map(([name, bytes]) => [name, CONTROL_TYPE, bytes] as [string, string, Uint8Array])
			]

			for (const [name, contentType, bytes] of written) {
				restores.push({ name, contentType, held: state.heldPart(name) })
				state.setPart(name, contentType, bytes)
			}
		}
	} catch (error) {
		restore()

		throw error
	}

	return restore
}

export const formControlsFeature = defineSheetFeature<XlsxDocument>({
	id: "formControls",
	commands: {
		"formControl.set": {
			info: { write: true },
			run: (context, command) => setControl(context, command.sheet, command.key, command.stamp, command.value),
			// An option button cleared right after it was chosen clears its group; cleared alone, it may change nothing.
			replaces: (document, queued, next) =>
				queued.sheet === next.sheet &&
				queued.key === next.key &&
				queued.stamp === next.stamp &&
				(next.value !== 0 ||
					queued.value === 0 ||
					controlStore(document.workbook).controls(next.sheet)?.list[next.key]?.kind !== "optionButton")
		},
		"formControl.insert": {
			info: { write: true, protection: "objects" },
			run: (context, command) => insertControl(context, command.sheet, command.kind, command.from, command.text)
		},
		"formControl.format": {
			info: { write: true, protection: "objects" },
			run: (context, command) => formatControl(context, command.sheet, command.key, command.stamp, command.format)
		},
		"formControl.move": {
			info: { write: true, protection: "objects" },
			run: (context, command) => moveControl(context, command.sheet, command.key, command.stamp, command.anchor)
		},
		"formControl.delete": {
			info: { write: true, protection: "objects" },
			run: (context, command) => deleteControl(context, command.sheet, command.key, command.stamp)
		}
	},
	queries: {
		"formControl.values": { run: (context, request) => controlValues(context, request.sheet) }
	},
	ready: async (context, sheet) => {
		const entry = context.doc.entry(sheet)

		if (entry === undefined || entry.kind !== "worksheet" || context.doc.workbook.format === "ods") return { ranges: [] }

		const store = controlStore(context.doc.workbook)

		await store.load(context.doc, sheet, context.slicing)

		const failure = store.failure(sheet)

		if (failure !== null) throw new Error(failure)

		const controls = store.controls(sheet)

		return { ranges: [], layout: controls !== null && controls.list.length > 0 }
	},
	layout: {
		formControls: (context, sheet) => {
			const controls = controlStore(context.doc.workbook).controls(sheet)

			if (controls === null) return undefined

			const listed = listing(controls)

			return listed.controls.length === 0 ? undefined : listed
		}
	},
	save: context => syncOnSave(context)
})
