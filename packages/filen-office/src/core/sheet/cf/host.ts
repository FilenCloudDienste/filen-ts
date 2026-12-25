import type { SheetId, SheetLocale, SheetRange } from "../protocol"
import type { SheetReadContext } from "../registry"
import type { SheetStore } from "../../xlsx/model/store"
import { CellKind, FormulaKind, SLOT_BLOCK, type XlsxSheetModel } from "../../xlsx/model/types"
import { cellKeyOf } from "../../xlsx/edit/history"
import { EN_US_LOCALE, textNumberParser } from "../input/locale"
import { textDateParser } from "../formula/textDates"
import type { NumFmtLocale } from "../numfmt/locale"
import { dateSerial, isoSerial, type DateBase } from "../numfmt/date"
import type { XlsxDocument } from "../../xlsx/edit/document"
import type { FormulaHost, FormulaPosition } from "./formula/evaluate"
import { FormulaError, Unsupported, type FormulaRef, type FormulaValue, type Scalar } from "./formula/values"
import { engineValue, type EntryCell } from "./engine"

// What a rule's formula reads from a workbook: its cells' values (a formula cell's result as the session shows it),
// its sheets by name, its defined names and today's date from the session's clock.

const DAY_MS = 86_400_000

// Which arrays are dynamic (what `spill` reads) comes from the workbook's metadata part, read once.
export async function loadSpills(context: SheetReadContext<XlsxDocument>): Promise<void> {
	await context.doc.loadDynamicArrays()
}

// The workbook's engine, for rules whose formulas only it calculates (FormulaHost.calculate), built from every sheet:
// here where its build shows nothing (no result the file lacks or calculates again on open), else by the session
// (SheetReadContext.engine), which sends what it shows as a change and keeps it built while the workbook is viewed.
// What asks while a build is under way waits for it, unless it runs in the session's queue (a query): a build waiting
// its turn there would wait for that call, which then builds the engine itself (the other build finds it built).
export function loadEngine(context: SheetReadContext<XlsxDocument>): Promise<void> {
	const document = context.doc

	if (document.engine !== null || engineFailed(context)) return Promise.resolve()

	// Builds are told apart by how the session builds for them (SheetReadContext.engine, one for calls in its queue).
	const key = context.engine ?? document
	const loads = engineLoads.get(document) ?? new Map<object, Promise<void>>()
	let loading = loads.get(key)

	if (loading === undefined) {
		loading = buildEngine(context).finally(() => {
			loads.delete(key)

			if (loads.size === 0) engineLoads.delete(document)
		})
		loads.set(key, loading)
		engineLoads.set(document, loads)
	}

	return loading
}

const engineLoads = new WeakMap<XlsxDocument, Map<object, Promise<void>>>()

// Whether loadEngine is building the workbook's engine now.
export function engineLoading(document: XlsxDocument): boolean {
	return engineLoads.has(document)
}

// A build that failed (it threw, or left the workbook without an engine) is not tried again for the same cells and
// settings: every tile or check asking would build the whole workbook anew. Cells edited (an edit, undo or redo) or new
// settings (a locale change) are tried with again.
const engineFailures = new WeakMap<XlsxDocument, { readonly edited: number; readonly settings: object }>()

// Whether the workbook's engine failed to build for the cells and settings the context reads.
export function engineFailed(context: SheetReadContext<XlsxDocument>): boolean {
	const failure = engineFailures.get(context.doc)

	return failure !== undefined && failure.edited === context.edited && failure.settings === context.doc.settings
}

async function buildEngine(context: SheetReadContext<XlsxDocument>): Promise<void> {
	const document = context.doc
	const failure = { edited: context.edited, settings: document.settings }

	try {
		// The engine is built from every sheet, with the tables and dynamic arrays (loadTables) its formulas read.
		await document.readyAllSheets(context.slicing, context.signal)

		if (document.allReady) await document.loadTables()

		if (document.engine !== null || !document.allReady || document.isClosed) return

		// Yields to the in-thread host only: in a worker (whose ready hooks yield) an edit could run beside the build.
		if (!document.hasMissingResults) await document.buildEngineSliced(undefined, document.hostClock())
		else await context.engine?.()
	} catch (error) {
		if (context.signal?.aborted !== true && !document.isClosed) engineFailures.set(document, failure)

		throw error
	}

	if (document.engine === null && !document.isClosed && context.signal?.aborted !== true) engineFailures.set(document, failure)
	else engineFailures.delete(document)
}

// A model's cell value at a slot as the session shows it: of a formula cell also a result it does not store, and one
// calculated again on open in place of the file's (XlsxDocument shownValue).
export function slotValue(document: XlsxDocument, model: XlsxSheetModel, row: number, col: number, slot: number): Scalar {
	const store = model.store as SheetStore
	const block = store.blocks[Math.floor(slot / SLOT_BLOCK)]
	const at = slot % SLOT_BLOCK

	if (block === undefined) return null

	const kind = (block.kinds[at] ?? 0) as CellKind
	const value = block.values[at] ?? 0

	if ((block.formulas?.[at] ?? -1) >= 0) {
		const shown = document.shownResults.get(model.id)?.get(cellKeyOf(row, col))

		if (shown !== undefined && (kind === CellKind.EMPTY || shown.recalculated === true))
			return shown.error && shown.value !== null ? FormulaError.of(String(shown.value)) : shown.value
	}

	switch (kind) {
		case CellKind.NUMBER:
			return value
		case CellKind.SHARED_STRING:
		case CellKind.INLINE_STRING:
		case CellKind.FORMULA_STRING:
			return document.stringOf(model, kind, value)
		case CellKind.BOOLEAN:
			return value !== 0
		case CellKind.ERROR:
			return FormulaError.of(model.store.strings.text(value))
		case CellKind.DATE: {
			const text = model.store.strings.text(value)
			const serial = isoSerial(text, document.dateBase)

			return Number.isNaN(serial) ? text : serial
		}
		default:
			return null
	}
}

// Text as a number where a formula needs one, as the workbook's engine reads it in the locale (formula/functions/plugin.ts
// adjustToExcel): a number, then a date or time (one without a year in the clock's).
export function textNumbers(
	locale: SheetLocale = EN_US_LOCALE,
	clock: () => number = Date.now,
	date1904: DateBase = false
): (text: string) => number | null {
	const number = textNumberParser(locale)
	const dateTime = textDateParser(locale, clock)

	return text => {
		const read = number(text)

		if (read !== undefined) return read
		// Words, most of what a column of text holds.
		if (!/\d/u.test(text)) return null

		const parts = dateTime(text)

		if (parts === undefined) return null

		const time = "hours" in parts ? (parts.hours * 3600 + parts.minutes * 60 + parts.seconds) / 86_400 : 0

		if (!("year" in parts)) return time

		// The day Excel's 1900 system alone has.
		if (parts.year === 1900 && parts.month === 2 && parts.day === 29) return date1904 ? null : 60 + time

		const serial = dateSerial(parts.year, parts.month, parts.day, date1904)

		return serial < 0 ? null : serial + time
	}
}

export class DocumentFormulaHost implements FormulaHost {
	private readonly document: XlsxDocument
	// The reading of text (numberOfText) in the locale it was made for.
	private texts: { readonly locale: SheetLocale | undefined; readonly read: (text: string) => number | null } | null = null
	// Set while a tile is built (FormulaHost.refused).
	refused: Set<string> | undefined

	constructor(document: XlsxDocument) {
		this.document = document
	}

	get date1904(): DateBase {
		return this.document.dateBase
	}

	get openDocument(): boolean {
		return this.document.workbook.format === "ods"
	}

	get numberOfText(): (text: string) => number | null {
		const { locale } = this.document.settings

		if (this.texts === null || this.texts.locale !== locale) {
			const shown = this.numFmtLocale

			// The month names shown, which an OpenDocument session's settings leave out (XlsxDocument entrySettings).
			this.texts = {
				locale,
				read: textNumbers(
					locale === undefined || shown === undefined ? locale : { ...locale, numFmt: shown },
					() => this.clock(),
					this.document.dateBase
				)
			}
		}

		return this.texts.read
	}

	get numFmtLocale(): NumFmtLocale | undefined {
		return this.document.numFmtLocale
	}

	private clock(): number {
		return this.document.settings.clock?.() ?? Date.now()
	}

	// A sheet that is not parsed yet cannot be read (its rules wait for it: SheetFeature.ready).
	private model(sheet: SheetId): XlsxSheetModel {
		const model = this.document.model(sheet)

		if (model === null) throw new Unsupported("a sheet not read yet")

		return model
	}

	value(sheet: SheetId, row: number, col: number): Scalar {
		const model = this.model(sheet)
		const slot = (model.store as SheetStore).locate(row, col)

		return slot < 0 ? null : slotValue(this.document, model, row, col, slot)
	}

	forEach(ref: FormulaRef, visit: (row: number, col: number, value: Scalar) => void): void {
		const model = this.model(ref.sheet)
		const range: SheetRange = ref

		;(model.store as SheetStore).forEachCell(range, (row, col, slot) => {
			const value = slotValue(this.document, model, row, col, slot)

			if (value !== null) visit(row, col, value)
		})
	}

	extent(sheet: SheetId): { readonly rows: number; readonly cols: number } {
		const store = this.model(sheet).store as SheetStore

		return { rows: store.rowExtent, cols: store.colExtent }
	}

	// What the cell's dynamic array spills over: its formula's range, which follows every calculation of it
	// (XlsxDocument resizeSpill). A legacy array formula over a block is no spill (A1# on it is #REF! in Excel).
	spill(sheet: SheetId, row: number, col: number): { readonly rows: number; readonly cols: number } | null {
		const store = this.model(sheet).store as SheetStore
		const slot = store.locate(row, col)
		const id = slot < 0 ? -1 : store.formula(slot)

		if (id < 0 || store.formulas.kind(id) !== FormulaKind.ARRAY) return null

		const formula = store.formulas.formula(id)
		const ref = formula.ref

		if (ref === null || ref.startRow !== row || ref.startCol !== col || !this.document.isDynamicArray(formula.cellMetadata)) return null

		return { rows: ref.endRow - ref.startRow + 1, cols: ref.endCol - ref.startCol + 1 }
	}

	sheetByName(name: string): SheetId | null {
		const upper = name.toUpperCase()

		return this.document.workbook.sheets.find(entry => entry.name.toUpperCase() === upper)?.id ?? null
	}

	definedName(name: string, sheet: SheetId): string | null {
		const upper = name.toUpperCase()
		const names = this.document.workbook.definedNames

		return (
			names.find(entry => entry.sheet === sheet && entry.name.toUpperCase() === upper)?.formula ??
			names.find(entry => entry.sheet === null && entry.name.toUpperCase() === upper)?.formula ??
			null
		)
	}

	// The session's clock, in local time as Excel's TODAY() is.
	now(): number {
		const ms = this.clock()
		const local = ms - new Date(ms).getTimezoneOffset() * 60_000

		return dateSerial(1970, 1, 1, this.document.dateBase) + local / DAY_MS
	}

	today(): number {
		return Math.floor(this.now())
	}

	calculate(formula: string, position: FormulaPosition, entry?: EntryCell): FormulaValue | undefined {
		const engine = this.document.engine
		const index = this.document.engineIndex(position.sheet)
		const name = this.document.entry(position.sheet)?.name

		if (engine === null || index < 0 || name === undefined) return undefined

		return engineValue(
			engine,
			index,
			name,
			formula,
			position,
			entry === undefined ? undefined : { cell: entry, names: text => this.definedName(text, entry.sheet) },
			this.openDocument
		)
	}
}
