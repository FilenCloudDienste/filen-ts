import { loadEngine } from "../../sheet/cf/host"
import { numberText } from "../../sheet/cf/formula/values"
import {
	SCENARIO_MAX_CELLS,
	SCENARIO_MAX_NAME,
	type SheetCellAt,
	type SheetGoalSeek,
	type SheetScenario,
	type SheetScenarios,
	type WhatIfProblem
} from "../../sheet/data/whatIf"
import { localizedInput } from "../../sheet/input/locale"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetCommandOf,
	type SheetId,
	type SheetLocale,
	type SheetRange,
	type SheetRefusal
} from "../../sheet/protocol"
import { cellName } from "../../sheet/refs/cellRef"
import { defineSheetFeature, type SheetChangeSink, type SheetHandled, type SheetReadContext } from "../../sheet/registry"
import type { Slicing } from "../../slicing"
import { encodeUtf8, escapeAttribute, parseXml } from "../../xml/index"
import type { SheetStore } from "../model/store"
import { decodeXstring, xstringAttribute } from "../model/strings"
import { CellKind, FormulaFlag, FormulaKind, type XlsxSheetModel } from "../model/types"
import { childElements } from "../read/styleRecords"
import { RefRefused } from "../refs/catalogue"
import { refState } from "../refs/state"
import { parseCellRef } from "../write/text"
import { cellEmptier, entryYear, readEntry, setCells, splitsArray, writeLogged } from "./cells"
import type { XlsxDocument } from "./document"
import { elementPrefix } from "./dv"
import { StyleLimitError } from "./format"
import { CellLog, type CellState } from "./history"

// What-If Analysis over a workbook: Goal Seek (a search the engine runs without writing anything, its answer kept by
// writing the value), data tables made over a range (ECMA-376 Part 1 §18.3.1.40, t="dataTable"; the engine then
// calculates them as it does a file's), and the sheet's scenarios (§18.3.1.77, §18.3.1.76, §18.3.1.48), whose section
// is written through the reference catalogue's state so structure edits go on moving their cells.

function refused(detail: WhatIfProblem): { readonly refused: SheetRefusal } {
	return { refused: { reason: "whatIf", detail } }
}

function inGrid(at: SheetCellAt): boolean {
	return (
		Number.isInteger(at.row) &&
		Number.isInteger(at.col) &&
		at.row >= 0 &&
		at.col >= 0 &&
		at.row < SHEET_MAX_ROWS &&
		at.col < SHEET_MAX_COLS
	)
}

function inside(range: SheetRange, at: SheetCellAt): boolean {
	return at.row >= range.startRow && at.row <= range.endRow && at.col >= range.startCol && at.col <= range.endCol
}

// --- Goal Seek ---

async function goalSeek(
	context: SheetReadContext<XlsxDocument>,
	request: { readonly sheet: SheetId; readonly formula: SheetCellAt; readonly target: number; readonly input: SheetCellAt }
): Promise<SheetGoalSeek | { readonly refused: SheetRefusal }> {
	const { sheet, formula, target, input } = request
	const document = context.doc

	if (!inGrid(formula) || !inGrid(input) || !Number.isFinite(target)) return { refused: { reason: "tooLarge" } }
	if (formula.row === input.row && formula.col === input.col) return refused("goalSeekInput")

	const model = await document.ready(sheet, context.slicing)
	const store = model.store as SheetStore
	const formulaSlot = store.locate(formula.row, formula.col)

	if (formulaSlot < 0 || store.formula(formulaSlot) < 0) return refused("goalSeekFormula")

	const inputSlot = store.locate(input.row, input.col)

	if (
		inputSlot >= 0 &&
		(store.formula(inputSlot) >= 0 || (store.kind(inputSlot) !== CellKind.NUMBER && store.kind(inputSlot) !== CellKind.EMPTY))
	)
		return refused("goalSeekInput")

	await loadEngine(context)

	const engine = document.engine
	const index = document.engineSheets.indexOf(sheet)

	if (engine === null || index < 0) return { refused: { reason: "unsupported", detail: "goalSeek" } }

	const answer = engine.goalSeek(index, formula, target, input)

	if (answer === "busy") return { refused: { reason: "unsupported", detail: "goalSeek" } }

	return answer ?? refused("goalSeekNone")
}

// A number written into a cell as it is (canonical, not typed: a percent cell keeps it).
function setValue(document: XlsxDocument, command: SheetCommandOf<"whatIf.setValue">, changes: SheetChangeSink, slicing?: Slicing) {
	if (!inGrid(command.at) || !Number.isFinite(command.value)) return Promise.resolve<SheetHandled>({ refused: { reason: "tooLarge" } })

	return setCells(
		document,
		command.sheet,
		{ rows: [command.at.row], cols: [command.at.col], inputs: [numberText(command.value)], canonical: [1] },
		changes,
		undefined,
		slicing
	)
}

// --- Data tables ---

async function dataTable(
	document: XlsxDocument,
	command: SheetCommandOf<"whatIf.dataTable">,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const { sheet, range, rowInput, colInput } = command

	// OpenDocument has no data-table formula to write it as (table:multiple-operations is a formula of each cell).
	if (document.workbook.format === "ods") return { refused: { reason: "unsupported", detail: "dataTable" } }

	if (
		!inGrid({ row: range.startRow, col: range.startCol }) ||
		!inGrid({ row: range.endRow, col: range.endCol }) ||
		range.endRow <= range.startRow ||
		range.endCol <= range.startCol
	)
		return refused("dataTableRange")

	const inputs = [rowInput, colInput].filter(at => at !== null)

	if (inputs.length === 0 || inputs.some(at => !inGrid(at) || inside(range, at))) return refused("dataTableInput")
	if (rowInput !== null && colInput !== null && rowInput.row === colInput.row && rowInput.col === colInput.col)
		return refused("dataTableInput")

	const results: SheetRange = { startRow: range.startRow + 1, startCol: range.startCol + 1, endRow: range.endRow, endCol: range.endCol }
	const count = (results.endRow - results.startRow + 1) * (results.endCol - results.startCol + 1)

	if (count > SHEET_MAX_EDIT_CELLS) return { refused: { reason: "tooLarge" } }

	const model = await document.ready(sheet, slicing)
	const rows: number[] = []
	const cols: number[] = []

	for (let row = results.startRow; row <= results.endRow; row++)
		for (let col = results.startCol; col <= results.endCol; col++) {
			if (document.locked(sheet, row, col)) return { refused: { reason: "protectedSheet" } }

			rows.push(row)
			cols.push(col)
		}

	if (splitsArray(model, rows, cols)) return { refused: { reason: "arrayFormula" } }

	// As setCells: the engine is built from the cells as they stand before the edit, so the edit is what it recalculates.
	if (document.engine === null && document.allReady) {
		await document.loadTables()
		await document.buildEngineSliced(changes, document.hostClock())
	}

	const twoD = rowInput !== null && colInput !== null
	// Two inputs: r1 the row input cell (the top row's values), r2 the column input cell, as Excel writes them.
	const first = (rowInput ?? colInput) as SheetCellAt
	const formula = model.store.formulas.add({
		kind: FormulaKind.DATA_TABLE,
		text: "",
		sharedIndex: -1,
		ref: results,
		flags: twoD ? FormulaFlag.TWO_D | FormulaFlag.ROW_INPUT : rowInput !== null ? FormulaFlag.ROW_INPUT : 0,
		cellMetadata: -1,
		r1: cellName(first.row, first.col),
		...(twoD && { r2: cellName(colInput.row, colInput.col) })
	})
	const states: CellState[] = []
	const emptied = cellEmptier(document, model)

	try {
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i] ?? 0
			const col = cols[i] ?? 0
			const existing = document.state(sheet, row, col)

			if (i === 0) {
				const style = existing.present ? existing.style : document.startingStyle(model, row, col)

				states.push({ present: true, kind: CellKind.EMPTY, value: 0, style, formula, shown: undefined })
			} else states.push(emptied(row, col, existing))
		}
	} catch (error) {
		if (error instanceof StyleLimitError) return { refused: { reason: "styleLimit" } }

		throw error
	}

	const step = await writeLogged(document, sheet, rows, cols, states, new CellLog(), changes, slicing)

	changes.select(sheet, { activeRow: range.startRow, activeCol: range.startCol, ranges: [range] })

	return step
}

// --- Scenarios ---

interface ScenarioCell {
	readonly row: number
	readonly col: number
	// As the file writes it (val): a number in its en-US form, else text.
	readonly value: string
	// Attributes kept as they were (deleted, undone, numFmtId).
	readonly rest: string
}

interface ScenarioRecord {
	readonly name: string
	readonly comment: string
	readonly user: string
	readonly locked: boolean
	readonly hidden: boolean
	readonly cells: readonly ScenarioCell[]
}

interface ScenarioSection {
	readonly current: number
	readonly show: number
	// The result cells a summary reports (sqref), kept as written.
	readonly sqref: string | undefined
	readonly scenarios: readonly ScenarioRecord[]
}

const EMPTY_SECTION: ScenarioSection = { current: -1, show: -1, sqref: undefined, scenarios: [] }

function flag(value: string | undefined): boolean {
	return value === "1" || value === "true"
}

function whole(value: string | undefined): number {
	const number = value === undefined ? Number.NaN : Number(value)

	return Number.isInteger(number) ? number : -1
}

function readScenarios(markup: string): ScenarioSection {
	if (markup.trim() === "") return EMPTY_SECTION

	const document = parseXml(encodeUtf8(`<sections>${markup}</sections>`))
	const root = [...childElements(document, document.documentElement())].find(node => document.localName(node) === "scenarios")

	if (root === undefined) return EMPTY_SECTION

	const scenarios: ScenarioRecord[] = []

	for (const node of childElements(document, root)) {
		if (document.localName(node) !== "scenario") continue

		const cells: ScenarioCell[] = []

		for (const input of childElements(document, node)) {
			if (document.localName(input) !== "inputCells") continue

			const at = parseCellRef(document.attribute(input, "r") ?? "")

			if (at === undefined) continue

			const rest = ["deleted", "undone", "numFmtId"]
				.map(name => {
					const value = document.attribute(input, name)

					return value === undefined ? "" : ` ${name}="${escapeAttribute(value)}"`
				})
				.join("")

			cells.push({ row: at.row, col: at.col, value: decodeXstring(document.attribute(input, "val") ?? ""), rest })
		}

		scenarios.push({
			name: decodeXstring(document.attribute(node, "name") ?? ""),
			comment: decodeXstring(document.attribute(node, "comment") ?? ""),
			user: decodeXstring(document.attribute(node, "user") ?? ""),
			locked: flag(document.attribute(node, "locked")),
			hidden: flag(document.attribute(node, "hidden")),
			cells
		})
	}

	return {
		current: whole(document.attribute(root, "current")),
		show: whole(document.attribute(root, "show")),
		sqref: document.attribute(root, "sqref"),
		scenarios
	}
}

// The section's markup, "" when it holds no scenario (its element requires one).
function scenariosMarkup(section: ScenarioSection, prefix: string): string {
	if (section.scenarios.length === 0) return ""

	const tag = (name: string): string => (prefix === "" ? name : `${prefix}:${name}`)
	const attribute = (name: string, value: string): string => ` ${name}="${escapeAttribute(value)}"`
	const text = (name: string, value: string): string => ` ${name}="${xstringAttribute(value)}"`
	let markup = `<${tag("scenarios")}`

	if (section.current >= 0 && section.current < section.scenarios.length) markup += attribute("current", String(section.current))
	if (section.show >= 0 && section.show < section.scenarios.length) markup += attribute("show", String(section.show))
	if (section.sqref !== undefined) markup += attribute("sqref", section.sqref)

	markup += ">"

	for (const scenario of section.scenarios) {
		markup += `<${tag("scenario")}${text("name", scenario.name)}`

		if (scenario.locked) markup += attribute("locked", "1")
		if (scenario.hidden) markup += attribute("hidden", "1")

		markup += attribute("count", String(scenario.cells.length))

		if (scenario.user !== "") markup += text("user", scenario.user)
		if (scenario.comment !== "") markup += text("comment", scenario.comment)

		markup += ">"

		for (const cell of scenario.cells)
			markup += `<${tag("inputCells")}${attribute("r", cellName(cell.row, cell.col))}${cell.rest}${text("val", cell.value)}/>`

		markup += `</${tag("scenario")}>`
	}

	return `${markup}</${tag("scenarios")}>`
}

// The sheet's scenarios as they now are, with their markup; refused where another edit writes the section.
function currentScenarios(
	document: XlsxDocument,
	model: XlsxSheetModel
): { section: ScenarioSection; markup: readonly string[] } | SheetRefusal {
	try {
		const markup = refState(document.workbook).sectionMarkup(model, "scenarios")

		return { section: readScenarios(markup.join("")), markup }
	} catch (error) {
		if (error instanceof RefRefused) return error.refusal

		throw error
	}
}

// Whether sheet protection holds the scenarios' own protection to account (scenarios not among what it allows).
function guarded(model: XlsxSheetModel): boolean {
	return model.protection !== null && !model.protection.allows.has("scenarios")
}

// A value as the file writes it: a number in its en-US form, text as it is.
function storedValue(document: XlsxDocument, input: string, locale: SheetLocale | undefined): string | null {
	const entry = readEntry(input, false, document.dateBase, locale, entryYear(document))

	switch (entry.type) {
		case "empty":
			return ""
		case "number":
			return numberText(entry.value)
		case "boolean":
			return entry.value ? "TRUE" : "FALSE"
		case "text":
		case "error":
			return entry.text
		case "formula":
			return null
	}
}

// A stored value as a canonical entry: a number as itself, TRUE and FALSE as booleans, other text as text.
function storedEntry(value: string): string {
	if (value === "" || /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value) || value === "TRUE" || value === "FALSE") return value

	return `'${value}`
}

async function listScenarios(
	context: SheetReadContext<XlsxDocument>,
	sheet: SheetId
): Promise<SheetScenarios | { readonly refused: SheetRefusal }> {
	const document = context.doc

	if (document.workbook.format === "ods") return { refused: { reason: "unsupported", detail: "scenarios" } }

	const model = await document.ready(sheet, context.slicing)
	const current = currentScenarios(document, model)

	if ("reason" in current) return { refused: current }

	const locale = context.settings.locale

	return {
		scenarios: current.section.scenarios.map((scenario): SheetScenario => ({
			name: scenario.name,
			comment: scenario.comment,
			user: scenario.user,
			locked: scenario.locked,
			hidden: scenario.hidden,
			cells: scenario.cells.map(cell => ({ row: cell.row, col: cell.col, value: localizedInput(cell.value, locale) }))
		})),
		current: current.section.current,
		protected: guarded(model)
	}
}

// The section written as `after`, undone to `before`: one step.
function writeSection(
	document: XlsxDocument,
	model: XlsxSheetModel,
	before: readonly string[],
	after: readonly string[],
	changes: SheetChangeSink
): SheetHandled {
	const state = refState(document.workbook)
	const write = (occurrences: readonly string[]): void => {
		state.setSection(model, "scenarios", occurrences)
	}

	write(after)
	changes.layout(model.id)

	const bytes = 2 * (before.join("").length + after.join("").length)

	return {
		bytes,
		undo: sink => {
			write(before)
			sink.layout(model.id)
		},
		redo: sink => {
			write(after)
			sink.layout(model.id)
		}
	}
}

async function setScenario(
	context: SheetReadContext<XlsxDocument>,
	command: SheetCommandOf<"scenario.set">,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const document = context.doc
	const { sheet, index, scenario } = command

	if (document.workbook.format === "ods") return { refused: { reason: "unsupported", detail: "scenarios" } }

	const name = scenario.name.trim()

	if (name === "" || name.length > SCENARIO_MAX_NAME) return refused("scenarioName")
	if (scenario.cells.length === 0 || scenario.cells.length > SCENARIO_MAX_CELLS || !scenario.cells.every(inGrid))
		return refused("scenarioCells")
	if (scenario.values.length !== scenario.cells.length) return refused("scenarioValues")

	const model = await document.ready(sheet, context.slicing)
	const store = model.store as SheetStore
	const current = currentScenarios(document, model)

	if ("reason" in current) return { refused: current }

	const scenarios = current.section.scenarios
	const replaced = index === null ? undefined : scenarios[index]

	if (index !== null && replaced === undefined) return refused("scenarioMissing")
	if (replaced !== undefined && replaced.locked && guarded(model)) return refused("scenarioLocked")
	if (scenarios.some((other, k) => k !== index && other.name.toLowerCase() === name.toLowerCase())) return refused("scenarioName")

	const seen = new Set<string>()
	const cells: ScenarioCell[] = []

	for (const [k, at] of scenario.cells.entries()) {
		const key = `${String(at.row)}:${String(at.col)}`

		if (seen.has(key)) continue

		seen.add(key)

		const slot = store.locate(at.row, at.col)

		if (slot >= 0 && store.formula(slot) >= 0) return refused("scenarioFormula")

		const value = storedValue(document, scenario.values[k] ?? "", context.settings.locale)

		if (value === null) return refused("scenarioValues")

		const kept = replaced?.cells.find(cell => cell.row === at.row && cell.col === at.col)

		cells.push({ row: at.row, col: at.col, value, rest: kept?.rest.replace(/ numFmtId="[^"]*"/, "") ?? "" })
	}

	const record: ScenarioRecord = {
		name,
		comment: scenario.comment,
		user: replaced?.user ?? context.settings.author ?? "",
		locked: scenario.locked,
		hidden: scenario.hidden,
		cells
	}
	const next: ScenarioSection = {
		...current.section,
		scenarios: index === null ? [...scenarios, record] : scenarios.map((other, k) => (k === index ? record : other))
	}
	const markup = scenariosMarkup(next, await elementPrefix(document.workbook, model))

	return writeSection(document, model, current.markup, markup === "" ? [] : [markup], changes)
}

async function deleteScenario(
	context: SheetReadContext<XlsxDocument>,
	command: SheetCommandOf<"scenario.delete">,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const document = context.doc
	const model = await document.ready(command.sheet, context.slicing)
	const current = currentScenarios(document, model)

	if ("reason" in current) return { refused: current }

	const scenarios = current.section.scenarios
	const removed = scenarios[command.index]

	if (removed === undefined) return refused("scenarioMissing")
	if (removed.locked && guarded(model)) return refused("scenarioLocked")

	const shift = (at: number): number => (at === command.index ? -1 : at > command.index ? at - 1 : at)
	const next: ScenarioSection = {
		...current.section,
		current: shift(current.section.current),
		show: shift(current.section.show),
		scenarios: scenarios.filter((_, k) => k !== command.index)
	}
	const markup = scenariosMarkup(next, await elementPrefix(document.workbook, model))

	return writeSection(document, model, current.markup, markup === "" ? [] : [markup], changes)
}

// Show: the scenario's values written into its changing cells and the scenario marked shown, one step.
async function showScenario(
	context: SheetReadContext<XlsxDocument>,
	command: SheetCommandOf<"scenario.show">,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const document = context.doc
	const model = await document.ready(command.sheet, context.slicing)
	const current = currentScenarios(document, model)

	if ("reason" in current) return { refused: current }

	const scenario = current.section.scenarios[command.index]

	if (scenario === undefined) return refused("scenarioMissing")
	if (scenario.cells.length === 0) return null

	const written = await setCells(
		document,
		command.sheet,
		{
			rows: scenario.cells.map(cell => cell.row),
			cols: scenario.cells.map(cell => cell.col),
			inputs: scenario.cells.map(cell => storedEntry(cell.value)),
			canonical: scenario.cells.map(() => 1)
		},
		changes,
		undefined,
		context.slicing
	)

	if (written === null || "refused" in written) return written

	const next: ScenarioSection = { ...current.section, current: command.index, show: command.index }
	const markup = scenariosMarkup(next, await elementPrefix(document.workbook, model))

	if (markup === current.markup.join("")) return written

	const marked = writeSection(document, model, current.markup, [markup], changes)

	if (marked === null || "refused" in marked) return written

	return {
		bytes: written.bytes + marked.bytes,
		undo: async sink => {
			await marked.undo(sink)
			await written.undo(sink)
		},
		redo: async sink => {
			await written.redo(sink)
			await marked.redo(sink)
		}
	}
}

export const whatIfFeature = defineSheetFeature<XlsxDocument>({
	id: "whatIf",
	commands: {
		"whatIf.setValue": {
			info: { write: true },
			run: (context, command) => setValue(context.doc, command, context.changes, context.slicing)
		},
		"whatIf.dataTable": {
			info: { write: true },
			run: (context, command) => dataTable(context.doc, command, context.changes, context.slicing)
		},
		"scenario.set": { info: { write: true }, run: (context, command) => setScenario(context, command, context.changes) },
		"scenario.delete": { info: { write: true }, run: (context, command) => deleteScenario(context, command, context.changes) },
		"scenario.show": { info: { write: true }, run: (context, command) => showScenario(context, command, context.changes) }
	},
	queries: {
		"whatIf.goalSeek": { run: (context, request) => goalSeek(context, request) },
		"scenario.list": { run: (context, request) => listScenarios(context, request.sheet) }
	}
})
