import { CellFlag, type SheetCell, type SheetId, type SheetLocale, type SheetRange } from "../protocol"
import { localizedInput, localizeFormula } from "../input/locale"
import { defineSheetFeature, type SheetReadContext } from "../registry"
import { typedSerial, type XlsxDocument } from "../../xlsx/edit/document"
import { entryYear, readEntry } from "../../xlsx/edit/cells"
import { setValidation } from "../../xlsx/edit/dv"
import { DocumentFormulaHost, loadEngine, loadSpills, slotValue } from "../cf/host"
import type { SheetStore } from "../../xlsx/model/store"
import { sliceClock } from "../../slicing"
import { SectionCache } from "../cf/sections"
import { formulaSheets } from "../cf/formula/evaluate"
import { FormulaError, textNumber, type Scalar } from "../cf/formula/values"
import { readValidations, validationAt, type DvErrorStyle, type DvOperator, type DvRule, type DvType } from "./rules"
import { entryResult, listItems, meetsValidation, type DvListItem } from "./validate"

// Data validation on an xlsx session: which cells offer a list or show an input message (the layout's
// "validations"), a list's items, the check of an entry before it is written, and validations set and cleared.

// A validation as a dialog shows and edits it: bounds and a list's source as typed ("=" before a formula, a list's
// items comma-separated, dates and times as typed into a cell).
export interface SheetValidationRule {
	readonly type: DvType
	readonly operator: DvOperator
	readonly value1: string
	readonly value2: string
	readonly allowBlank: boolean
	readonly inCellDropdown: boolean
	readonly showInputMessage: boolean
	readonly promptTitle: string
	readonly prompt: string
	readonly showErrorMessage: boolean
	readonly errorStyle: DvErrorStyle
	readonly errorTitle: string
	readonly error: string
}

// What an entry that breaks its cell's validation shows (null title and message: the app's own words).
export interface SheetValidationAlert {
	readonly style: DvErrorStyle
	readonly title: string | null
	readonly message: string | null
}

// Where a scan another call stopped goes on (ask again with it): the session version and sheet it was read at, the
// rule and range it was in, the first cell there not judged yet, and the cells found before it. A version since
// changed starts the scan over.
export interface SheetInvalidResume {
	readonly sheet: SheetId
	readonly version: number
	readonly rule: number
	readonly range: number
	readonly row: number
	readonly col: number
	readonly cells: Uint32Array
}

// The cells whose value breaks their validation, as (row, col) pairs; `more`: the scan stopped at
// SHEET_INVALID_LIMIT; `resume`: it stopped for another call queued behind it, `cells` being what it had read by
// then (ask again with it).
export interface SheetInvalidCells {
	readonly cells: Uint32Array
	readonly more: boolean
	readonly resume: SheetInvalidResume | null
}

// The cells one scan marks at most (Calc's Mark Invalid Data stops at as many).
export const SHEET_INVALID_LIMIT = 1_000

// The cells that offer a list or show an input message: `ranges` as quads (startRow, startCol, endRow, endCol), each
// with the index of its entry in `rules`.
export interface SheetValidationLayout {
	readonly ranges: Uint32Array
	readonly rules: Uint32Array
	readonly entries: readonly { readonly dropdown: boolean; readonly promptTitle: string | null; readonly prompt: string | null }[]
}

declare module "../protocol" {
	interface SheetLayoutExtensionMap {
		readonly validations: SheetValidationLayout
	}

	interface SheetQueryMap {
		// A list validation's items for a cell (each as shown and as typed in the session's locale), null when the cell
		// has none or its source cannot be read here.
		"validation.list": { request: SheetCell; result: { readonly items: readonly DvListItem[] } | null }
		// Whether typing `input` into the cell breaks its validation: what to show, or null when it may be written.
		"validation.check": { request: SheetCell & { readonly input: string }; result: SheetValidationAlert | null }
		// The validation of a cell, for the dialog that edits it; null when it has none.
		"validation.rule": { request: SheetCell; result: SheetValidationRule | null }
		// The cells of the sheet whose value breaks their validation (Excel's Circle Invalid Data, Calc's Mark Invalid
		// Data), whatever its error alert: a value a rule cannot judge here is not marked; a blank cell is, where the
		// rule does not ignore blanks.
		"validation.invalid": {
			request: { readonly sheet: SheetId; readonly resume?: SheetInvalidResume }
			result: SheetInvalidCells
		}
	}

	interface SheetCommandMap {
		// Sets the validation of every cell of `ranges` (null clears it), replacing what they had. Its formulas are typed
		// for `at` (the active cell; the top-left cell around the ranges when absent).
		"validation.set": {
			readonly sheet: SheetId
			readonly ranges: readonly SheetRange[]
			readonly rule: SheetValidationRule | null
			readonly at?: { readonly row: number; readonly col: number }
		}
	}
}

interface DocumentState {
	readonly host: DocumentFormulaHost
	readonly rules: SectionCache<readonly DvRule[]>
}

const states = new WeakMap<XlsxDocument, DocumentState>()

function stateOf(document: XlsxDocument): DocumentState {
	let state = states.get(document)

	if (state === undefined) {
		state = {
			host: new DocumentFormulaHost(document),
			rules: new SectionCache(["dataValidations", "extLst"], ([sections = [], ext = []]) =>
				readValidations(sections, ext.length === 0 ? null : ext.join(""))
			)
		}
		states.set(document, state)
	}

	return state
}

export function validations(context: SheetReadContext<XlsxDocument>, sheet: SheetId): readonly DvRule[] {
	const model = context.doc.model(sheet)

	return model === null ? [] : stateOf(context.doc).rules.get(context.doc.workbook, model, context.version)
}

// The sheets a rule's formula reads (names followed), read before it is evaluated: every sheet for one that reads a
// sheet only known when it runs, and the workbook's engine for one only it calculates.
async function readNamedSheets(context: SheetReadContext<XlsxDocument>, sheet: SheetId, formula: string): Promise<void> {
	const read = formulaSheets(formula, sheet, stateOf(context.doc).host)

	if (read.engine) await loadEngine(context)

	// A spill range reads which arrays are dynamic from the workbook's metadata part, read once.
	if (read.spills) await loadSpills(context)

	for (const entry of context.doc.workbook.sheets) {
		if (entry.model !== null || entry.kind !== "worksheet") continue
		if (read.all || [...read.names].some(name => name.toUpperCase() === entry.name.toUpperCase()))
			await context.doc.ready(entry.id, context.slicing, context.signal)
	}
}

function layoutOf(rules: readonly DvRule[]): SheetValidationLayout | undefined {
	const ranges: number[] = []
	const indices: number[] = []
	const entries: { dropdown: boolean; promptTitle: string | null; prompt: string | null }[] = []

	for (const rule of rules) {
		const dropdown = rule.type === "list" && !rule.hideDropDown && rule.formula1 !== null
		const prompt = rule.showInputMessage && ((rule.prompt ?? "") !== "" || (rule.promptTitle ?? "") !== "")

		if (!dropdown && !prompt) continue

		const index = entries.length

		entries.push({ dropdown, promptTitle: prompt ? rule.promptTitle : null, prompt: prompt ? (rule.prompt ?? "") : null })

		for (const range of rule.ranges) {
			ranges.push(range.startRow, range.startCol, range.endRow, range.endCol)
			indices.push(index)
		}
	}

	return entries.length === 0 ? undefined : { ranges: Uint32Array.from(ranges), rules: Uint32Array.from(indices), entries }
}

// A bound or source as the dialog shows it, in the session's locale (a formula's separators, a number's decimal, a
// typed list's separator).
function typedOf(rule: DvRule, formula: string | null, date1904: boolean, locale: SheetLocale | undefined): string {
	if (formula === null) return ""

	if (rule.type === "list") {
		const text = formula.trim()
		const literal = text.startsWith('"') && text.endsWith('"') && text.length >= 2

		if (!literal) return `=${localizeFormula(formula, locale)}`

		const items = text.slice(1, -1).replace(/""/gu, '"')

		return locale?.argument === ";" ? items.split(",").join(";") : items
	}

	if (rule.type === "custom") return `=${localizeFormula(formula, locale)}`

	const number = textNumber(formula)

	if (number === null || /%/u.test(formula)) return `=${localizeFormula(formula, locale)}`
	if (rule.type === "date" || rule.type === "time") return typedSerial(rule.type === "time" ? number % 1 : number, date1904)

	return localizedInput(formula.trim(), locale)
}

export function ruleForDialog(rule: DvRule, date1904: boolean, locale?: SheetLocale): SheetValidationRule {
	return {
		type: rule.type,
		operator: rule.operator,
		value1: typedOf(rule, rule.formula1, date1904, locale),
		value2: typedOf(rule, rule.formula2, date1904, locale),
		allowBlank: rule.allowBlank,
		inCellDropdown: !rule.hideDropDown,
		showInputMessage: rule.showInputMessage,
		promptTitle: rule.promptTitle ?? "",
		prompt: rule.prompt ?? "",
		showErrorMessage: rule.showErrorMessage,
		errorStyle: rule.errorStyle,
		errorTitle: rule.errorTitle ?? "",
		error: rule.error ?? ""
	}
}

// The value an entry gives: what readEntry makes of it, a formula's result when it is calculated here (undefined
// when it is not).
function entryValue(
	context: SheetReadContext<XlsxDocument>,
	cell: SheetCell,
	input: string,
	host: DocumentFormulaHost
): Scalar | undefined {
	const document = context.doc
	const model = document.model(cell.sheet)
	const view = model === null ? null : document.cellView(cell.sheet, cell.row, cell.col)
	// Read as the session will store it: in the session's locale ("1,5" is 1.5 where "," is the decimal).
	const entry = readEntry(
		input,
		view !== null && (view.flags & CellFlag.TEXT_FORMAT) !== 0,
		document.date1904,
		document.settings.locale,
		entryYear(document)
	)

	switch (entry.type) {
		case "empty":
			return null
		case "formula":
			return entryResult(entry.text, cell, host)
		case "text":
			return entry.text
		case "error":
			return FormulaError.of(entry.text)
		case "boolean":
			return entry.value
		case "number":
			return entry.value
	}
}

// Rows of a range whose stored cells an invalid-data walk reads at once.
const INVALID_BAND_ROWS = 64

// Whether a range of a rule before `index` holds `inner` whole.
function heldBefore(rules: readonly DvRule[], index: number, inner: SheetRange): boolean {
	for (let i = 0; i < index; i++)
		for (const outer of rules[i]?.ranges ?? [])
			if (
				outer.startRow <= inner.startRow &&
				outer.endRow >= inner.endRow &&
				outer.startCol <= inner.startCol &&
				outer.endCol >= inner.endCol
			)
				return true

	return false
}

// Every rule's ranges walked for the values that break it, a cell judged by the rule validationAt gives it: stored
// cells only where blanks are ignored, every cell (blanks marked) where they are not, so a walk takes at most the
// range's stored cells and SHEET_INVALID_LIMIT blanks. Formula results are judged as they stand; one pending is not.
// Cells are walked in row-major order within a range, so a stopped walk goes on from the first cell it had not judged.
async function invalidCells(
	context: SheetReadContext<XlsxDocument>,
	sheet: SheetId,
	from: SheetInvalidResume | undefined
): Promise<SheetInvalidCells> {
	const document = context.doc

	if (!document.sheets().some(summary => summary.id === sheet && summary.kind === "worksheet"))
		return { cells: new Uint32Array(0), more: false, resume: null }

	const model = await document.ready(sheet, context.slicing, context.signal)
	const rules = validations(context, sheet)
	const store = model.store as SheetStore
	const host = stateOf(document).host
	const yielding = context.yielding
	const slicing = context.slicing ?? yielding?.slicing
	// A walk read at another version or sheet starts over.
	const resumed = from !== undefined && from.sheet === sheet && from.version === context.version ? from : undefined
	const found: number[] = resumed === undefined ? [] : Array.from(resumed.cells)
	let more = false
	// The first cell not judged when another call stopped the walk.
	const stop: { at: { rule: number; range: number; row: number; col: number } | null } = { at: null }

	for (const rule of rules)
		if (rule.type !== "none")
			for (const formula of [rule.formula1, rule.formula2]) if (formula !== null) await readNamedSheets(context, sheet, formula)

	// Started once the sheets are read: a resumed walk judges a whole slice before it can stop again.
	const clock = slicing === undefined ? undefined : sliceClock(slicing)
	// A turn given once the slice is up (`clock.due`, looked at first: no promise per cell); whether to stop, looked
	// at after it (nothing else runs between two): aborted, or another call waits behind this one, which then runs
	// first, the walk to go on from (row, col) of the rule's range.
	const pause = async (rule: number, range: number, row: number, col: number): Promise<boolean> => {
		await clock?.pause()

		if (context.signal?.aborted === true) return true
		if (yielding?.waiting() !== true) return false

		stop.at = { rule, range, row, col }

		return true
	}
	// One band's stored cells: row, column, slot.
	const slots: number[] = []
	// False once the limit is reached.
	const judge = (rule: DvRule, row: number, col: number, slot: number): boolean => {
		if (validationAt(rules, row, col) !== rule) return true

		let invalid: boolean

		if (slot < 0) invalid = !rule.allowBlank
		else {
			const value = slotValue(document, model, row, col, slot)

			if (value === null) invalid = store.formula(slot) < 0 && !rule.allowBlank
			else invalid = meetsValidation(rule, { sheet, row, col }, value, host) === false
		}

		if (!invalid) return true
		if (found.length >= SHEET_INVALID_LIMIT * 2) {
			more = true

			return false
		}

		found.push(row, col)

		return true
	}

	scan: for (let index = resumed?.rule ?? 0; index < rules.length; index++) {
		const rule = rules[index]

		if (rule === undefined || rule.type === "none") continue

		for (let at = resumed !== undefined && index === resumed.rule ? resumed.range : 0; at < rule.ranges.length; at++) {
			const range = rule.ranges[at]

			// A range an earlier rule's range holds whole: none of its cells is this rule's.
			if (range === undefined || heldBefore(rules, index, range)) continue

			// The first cell to judge: where a resumed walk stopped, else the range's first.
			const first = resumed !== undefined && index === resumed.rule && at === resumed.range
			const firstRow = first ? resumed.row : range.startRow
			const firstCol = first ? resumed.col : range.startCol

			if (rule.allowBlank) {
				// Stored cells read a band of rows at a time: what is held stays one band, and a walk the limit ends
				// reads no further.
				const last = Math.min(range.endRow, store.rowExtent - 1)

				for (let top = firstRow; top <= last; top += INVALID_BAND_ROWS) {
					slots.length = 0
					store.forEachCell(
						{ ...range, startRow: top, endRow: Math.min(last, top + INVALID_BAND_ROWS - 1) },
						(row, col, slot) => {
							slots.push(row, col, slot)
						}
					)

					for (let i = 0; i < slots.length; i += 3) {
						const row = slots[i] ?? 0
						const col = slots[i + 1] ?? 0

						if (row === firstRow && col < firstCol) continue
						if (!judge(rule, row, col, slots[i + 2] ?? -1)) break scan
						if (clock?.due === true && (await pause(index, at, row, col + 1))) break scan
					}

					if (clock?.due === true && (await pause(index, at, top + INVALID_BAND_ROWS, range.startCol))) break scan
				}

				continue
			}

			for (let row = firstRow; row <= range.endRow; row++)
				for (let col = row === firstRow ? firstCol : range.startCol; col <= range.endCol; col++) {
					if (!judge(rule, row, col, store.locate(row, col))) break scan
					if (clock?.due === true && (await pause(index, at, row, col + 1))) break scan
				}
		}
	}

	const cells = Uint32Array.from(found)

	return { cells, more, resume: stop.at === null ? null : { sheet, version: context.version, ...stop.at, cells } }
}

export const dataValidationFeature = defineSheetFeature<XlsxDocument>({
	id: "dataValidation",
	commands: {
		"validation.set": {
			info: { write: true },
			run: (context, command) =>
				setValidation(
					context.doc,
					command.sheet,
					command.ranges,
					command.rule,
					context.changes,
					command.at,
					context.settings.locale
				)
		}
	},
	queries: {
		"validation.list": {
			run: async (context, cell) => {
				const rule = validationAt(validations(context, cell.sheet), cell.row, cell.col)

				if (rule === null || rule.type !== "list" || rule.formula1 === null) return null

				await readNamedSheets(context, cell.sheet, rule.formula1)

				const document = context.doc
				const items = listItems(rule, cell, stateOf(document).host, (sheet, row, col) => {
					const view = document.cellView(sheet, row, col)

					return { text: view.text, input: (view.flags & CellFlag.FORMULA) !== 0 ? view.text : (view.input ?? view.text) }
				})

				// What choosing an item enters is typed in the session's locale, as cells.set reads it.
				const locale = context.settings.locale

				return items === null
					? null
					: { items: items.map(item => ({ text: item.text, input: localizedInput(item.input, locale) })) }
			}
		},
		"validation.check": {
			run: async (context, request) => {
				const rule = validationAt(validations(context, request.sheet), request.row, request.col)

				// Excel lets anything through a validation that shows no error alert.
				if (rule === null || !rule.showErrorMessage || rule.type === "none") return null

				for (const formula of [rule.formula1, rule.formula2])
					if (formula !== null) await readNamedSheets(context, request.sheet, formula)

				const host = stateOf(context.doc).host
				let value = entryValue(context, request, request.input, host)

				// A formula only the workbook's engine calculates: with the engine.
				if (value === undefined && context.doc.engine === null) {
					await loadEngine(context)

					value = entryValue(context, request, request.input, host)
				}

				// A cleared cell is never checked; a value not calculated here is not judged.
				if (value === null || value === undefined) return null

				const meets = meetsValidation(rule, request, value, host)

				// An empty title or message is the app's own words, as Excel shows its own.
				return meets === false
					? {
							style: rule.errorStyle,
							title: rule.errorTitle === "" ? null : rule.errorTitle,
							message: rule.error === "" ? null : rule.error
						}
					: null
			}
		},
		"validation.invalid": { run: (context, request) => invalidCells(context, request.sheet, request.resume) },
		"validation.rule": {
			run: (context, cell) => {
				const rule = validationAt(validations(context, cell.sheet), cell.row, cell.col)

				return rule === null ? null : ruleForDialog(rule, context.doc.date1904, context.settings.locale)
			}
		}
	},
	layout: {
		validations: (context, sheet) => layoutOf(validations(context, sheet))
	}
})
