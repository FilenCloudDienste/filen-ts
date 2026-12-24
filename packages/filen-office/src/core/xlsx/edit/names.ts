import { spliceAll } from "../../arrays"
import { reportNameLooks } from "../../sheet/cf/xlsx"
import { definedNameProblem, nameFromLabel, sameDefinedName, shownDefinedName } from "../../sheet/definedNames"
import { SHEET_MAX_COLS, SHEET_MAX_FORMULA_TEXT, SHEET_MAX_ROWS, type SheetCommandMap, type SheetId } from "../../sheet/protocol"
import { type NameRename, referenceText, renameNameInFormula, sameSheet, wellFormedFormula } from "../../sheet/refs/formulaRefs"
import { defineSheetFeature, type SheetChangeSink, type SheetHandled } from "../../sheet/registry"
import { CellKind, type XlsxDefinedName } from "../model/types"
import { nameWithFormula, planRefEdit, type RefPlan } from "../refs/plan"
import type { XlsxDocument } from "./document"
import { quotedSheetName } from "./filter"
import { reportLogged } from "./format"
import { CellLog } from "./history"
import { changedNames, rebuildEngine } from "./sheets"
import { cellBounds, planCellsOf } from "./structure-basic"

// The workbook's defined names (ECMA-376 Part 1 §18.2.6 definedName): listed as the app's name box and Name Manager
// show them (hidden ones are left out, as Excel's leave them out), defined, edited, renamed and deleted. A rename
// rewrites every formula, defined name and part that refers to the name (as Excel's Name Manager does); a name defined
// or deleted recalculates what reads it.

declare module "../../sheet/protocol" {
	interface SheetQueryMap {
		// `hidden`: hidden names too, each marked (a program's reads; the app's lists leave them out, as Excel's do).
		"names.list": { request: { readonly hidden?: boolean }; result: readonly SheetDefinedName[] }
	}

	interface SheetCommandMap {
		// A name defined (`formula` in the file's syntax, with or without "="), or the one `replaces` names edited:
		// renamed, pointed elsewhere, or both. A name keeps its scope.
		"names.define": {
			readonly name: string
			readonly scope: SheetId | null
			readonly formula: string
			readonly replaces?: SheetNameKey
		}
		"names.delete": { readonly names: readonly SheetNameKey[] }
		// Create from Selection: a workbook name for each row or column of `range` from the labels in its top row, left
		// column, bottom row or right column, naming the cells beside the label (Excel replaces a name already defined).
		"names.fromSelection": {
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly top: boolean
			readonly left: boolean
			readonly bottom: boolean
			readonly right: boolean
		}
	}

	interface SheetRefusalReasons {
		// A name that cannot be defined (detail: a DefinedNameProblem, "taken" when its scope has it already, "missing"
		// for a name the workbook lacks, "scope" for a scope that cannot be, "labels" for a selection without labels).
		definedName: true
	}
}

export interface SheetDefinedName {
	readonly name: string
	// The sheet a local name belongs to, null for a workbook-wide one.
	readonly sheet: SheetId | null
	// What it refers to, as written (no leading "=").
	readonly formula: string
	// Hidden (listed only when asked for).
	readonly hidden?: true
}

export interface SheetNameKey {
	readonly name: string
	// The sheet a local name belongs to, null for a workbook name.
	readonly scope: SheetId | null
}

// Create from Selection makes at most this many names in one step.
const MAX_CREATED_NAMES = 65_536

function refusedName(detail: string): { refused: { reason: "definedName"; detail: string } } {
	return { refused: { reason: "definedName", detail } }
}

function keyed(entry: XlsxDefinedName, key: SheetNameKey): boolean {
	return entry.sheet === key.scope && sameDefinedName(entry.name, key.name)
}

// A name by its scope and its name as sameDefinedName compares it: one Set or Map lookup in place of a scan.
function nameKey(scope: SheetId | null, name: string): string {
	return `${scope ?? ""}:${shownDefinedName(name).toUpperCase()}`
}

function setNames(document: XlsxDocument, names: readonly XlsxDefinedName[]): void {
	const workbook = document.workbook

	spliceAll(workbook.definedNames, 0, workbook.definedNames.length, names)
	workbook.changes.workbookSection("definedNames")
}

const NO_CELLS: Pick<RefPlan, "formulaCells"> = { formulaCells: new Map() }

// Formulas that read a name deleted lose the result they store (logged): the engine keeps a stored result where a
// formula reads a name it does not know, as a file's names it cannot read are kept; given again without one, they read
// #NAME? as Excel's recalculation gives them.
function dropStoredResults(
	document: XlsxDocument,
	before: readonly XlsxDefinedName[],
	after: readonly XlsxDefinedName[],
	log: CellLog
): void {
	const kept = new Set<string>()

	for (const entry of after) kept.add(nameKey(entry.sheet, entry.name))

	const gone = before.filter(entry => !kept.has(nameKey(entry.sheet, entry.name)))

	if (gone.length === 0) return

	const workbook = document.workbook
	// The sheets with a local name of each name (upper case, as shown) left: a workbook name gone is hidden there.
	const locals = new Map<string, string[]>()

	for (const entry of after) {
		if (entry.sheet === null) continue

		const sheet = workbook.sheet(entry.sheet)?.name

		if (sheet === undefined) continue

		const name = shownDefinedName(entry.name).toUpperCase()
		const list = locals.get(name)

		if (list === undefined) locals.set(name, [sheet])
		else list.push(sheet)
	}

	const renames: NameRename[] = []

	for (const entry of gone) {
		const scope = entry.sheet === null ? null : (workbook.sheet(entry.sheet)?.name ?? null)

		if (entry.sheet !== null && scope === null) continue

		const hiding = locals.get(shownDefinedName(entry.name).toUpperCase())

		renames.push({
			from: entry.name,
			to: `${entry.name}_`,
			scope,
			hidden: hiding === undefined ? () => false : sheet => hiding.some(name => sameSheet(name, sheet))
		})
	}

	if (renames.length === 0) return

	const reads = (formula: string, own: string): boolean => renames.some(rename => renameNameInFormula(formula, own, rename) !== formula)

	for (const [sheet, cells] of document.cellsNaming(new Set(gone.map(entry => entry.name.toUpperCase())))) {
		const model = document.model(sheet)
		const own = workbook.sheet(sheet)?.name

		if (model === null || own === undefined) continue

		for (const { row, col } of cells) {
			const state = document.state(sheet, row, col)

			if (state.formula < 0 || (state.kind === CellKind.EMPTY && state.shown === undefined)) continue
			if (!reads(document.formulaText(model, state.formula, row, col), own)) continue

			log.touch(sheet, row, col, () => state, false)
			document.write(sheet, row, col, { ...state, kind: CellKind.EMPTY, value: 0, shown: undefined })
		}
	}
}

// One edit of the names: `plan` (a rename's, applied first) and the names it leaves edited by `edit`. What the names
// change recalculates is logged once: the live engine takes the names in place, else it is built again; undo and
// redo put the log back and give the engine the names as they then are.
async function editNames(
	document: XlsxDocument,
	plan: RefPlan | null,
	edit: (names: readonly XlsxDefinedName[]) => readonly XlsxDefinedName[] | null,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const workbook = document.workbook
	const before = workbook.definedNames.slice()

	plan?.apply()

	const after = edit(workbook.definedNames.slice())

	if (after === null) {
		plan?.revert()

		return { refused: { reason: "structureLocked", detail: "definedNames" } }
	}

	setNames(document, after)

	const changed = changedNames(document, before)
	const cells = new Map<SheetId, { row: number; col: number }[]>()

	if (plan !== null) for (const sheet of plan.formulaCells.keys()) cells.set(sheet, planCellsOf(plan, sheet))

	const log = new CellLog()

	dropStoredResults(document, before, after, log)

	if (changed.size > 0 && !(document.engine !== null && document.syncEngine(before, cells, log, changes)))
		await rebuildEngine(document, plan ?? NO_CELLS, changed, log, changes)

	// Sealed after a rebuild too, which returns unsealed when there is nothing to build.
	log.seal((s, r, c) => document.state(s, r, c))

	const areas = [...cells].map(([sheet, list]) => [sheet, cellBounds(list)] as const)
	const report = (sink: SheetChangeSink): void => {
		for (const [sheet, area] of areas) if (area !== null) sink.content(sheet, area)

		reportLogged(log, sink, "content")

		if (changed.size > 0) reportNameLooks(document, sink)
	}
	// On undo and redo the log puts back what the edit changed: nothing the engine gives is stored.
	const sync = (from: readonly XlsxDefinedName[], sink: SheetChangeSink): void => {
		if (changed.size > 0 && document.engine !== null) document.syncEngine(from, new Map(), null, sink, [], false)
	}

	report(changes)

	return {
		bytes: (plan === null ? 0 : plan.bytes) + log.bytes + (before.length + after.length) * 64,
		undo: sink => {
			log.restore(document.restoreCell, "before")
			plan?.revert()
			setNames(document, before)
			sync(after, sink)
			report(sink)
		},
		redo: sink => {
			plan?.apply()
			setNames(document, after)
			log.restore(document.restoreCell, "after")
			sync(before, sink)
			report(sink)
		}
	}
}

// The formula a name is given, without its "=": null when it does not read as one.
function namedFormula(formula: string): string | null {
	const text = formula.trim().startsWith("=") ? formula.trim().slice(1) : formula.trim()

	return text === "" || text.length > SHEET_MAX_FORMULA_TEXT || !wellFormedFormula(text) ? null : text
}

// Every sheet read first: what reads a name can be on any of them.
async function allSheets(document: XlsxDocument): Promise<boolean> {
	await document.readyAllSheets()

	return document.allReady
}

// names.define: a new name, or the one `replaces` names renamed (every reference to it with it) and pointed at
// `formula`.
export async function defineName(
	document: XlsxDocument,
	request: SheetCommandMap["names.define"],
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const { name, scope, replaces } = request
	const workbook = document.workbook
	const names = workbook.definedNames
	const at = replaces === undefined ? -1 : names.findIndex(entry => keyed(entry, replaces))
	const existing = names[at]

	if (replaces !== undefined && existing === undefined) return refusedName("missing")
	if (existing !== undefined && existing.sheet !== scope) return refusedName("scope")
	if (scope !== null && document.entry(scope)?.kind !== "worksheet") return refusedName("scope")

	const renamed = existing === undefined || existing.name !== name

	if (renamed) {
		const problem = definedNameProblem(name)

		if (problem !== null) return refusedName(problem)
		if (names.some((entry, k) => k !== at && entry.sheet === scope && sameDefinedName(entry.name, name))) return refusedName("taken")
	}

	const formula = namedFormula(request.formula)

	if (formula === null) return { refused: { reason: "formula" } }
	if (existing !== undefined && !renamed && existing.formula === formula) return null
	if (!(await allSheets(document))) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	let plan: RefPlan | null = null

	if (existing !== undefined && renamed) {
		const sheet = scope ?? workbook.sheets[0]?.id

		if (sheet === undefined) return refusedName("scope")

		const planned = await planRefEdit(workbook, { kind: "renameName", sheet, scope, from: existing.name, to: name })

		if (!planned.ok) return { refused: planned.refusal }

		plan = planned.plan
	}

	return editNames(
		document,
		plan,
		current => {
			if (existing === undefined) return [...current, { name, sheet: scope, formula, hidden: false, source: null }]

			// The plan renamed it (and rewrote what its formula refers to): it is pointed at `formula` now.
			const index = current.findIndex(entry => entry.sheet === scope && sameDefinedName(entry.name, name))
			const entry = current[index]

			if (entry === undefined) return null
			if (entry.formula === formula) return current

			const next = nameWithFormula(entry, formula)

			if (next === null) return null

			const out = current.slice()

			out[index] = next

			return out
		},
		changes
	)
}

// A sheet's built-in names (_xlnm.Print_Area, _xlnm.Print_Titles) set to a formula each, or removed (null): one edit
// of the names, as the page setup writes them. Null when every name already is what it is given.
export async function setBuiltInNames(
	document: XlsxDocument,
	sheet: SheetId,
	names: readonly { readonly name: string; readonly formula: string | null }[],
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const current = document.workbook.definedNames
	const wanted = names.filter(entry => {
		const existing = current.find(named => named.sheet === sheet && sameDefinedName(named.name, entry.name))

		return entry.formula === null ? existing !== undefined : existing?.formula !== entry.formula
	})

	if (wanted.length === 0) return null
	if (!(await allSheets(document))) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	return editNames(
		document,
		null,
		list => {
			let out = list.slice()

			for (const { name, formula } of wanted) {
				const index = out.findIndex(named => named.sheet === sheet && sameDefinedName(named.name, name))
				const existing = out[index]

				if (formula === null) {
					out = out.filter((_, k) => k !== index)

					continue
				}

				if (existing === undefined) {
					out.push({ name, sheet, formula, hidden: false, source: null })

					continue
				}

				const next = nameWithFormula(existing, formula)

				if (next === null) return null

				out[index] = next
			}

			return out
		},
		changes
	)
}

// Workbook names added as one edit of the names (the names a slicer or timeline cache takes, "#N/A"); a name already
// defined refuses ("taken").
export async function addWorkbookNames(
	document: XlsxDocument,
	names: readonly { readonly name: string; readonly formula: string }[],
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const current = document.workbook.definedNames

	if (names.length === 0) return null

	for (const { name } of names) {
		const problem = definedNameProblem(name)

		if (problem !== null) return refusedName(problem)
		if (current.some(entry => sameDefinedName(entry.name, name))) return refusedName("taken")
	}

	if (!(await allSheets(document))) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	return editNames(
		document,
		null,
		list => [...list, ...names.map(({ name, formula }) => ({ name, sheet: null, formula, hidden: false, source: null }))],
		changes
	)
}

// names.delete: what referred to a name deleted reads #NAME? from then on, as in Excel.
export async function deleteNames(document: XlsxDocument, keys: readonly SheetNameKey[], changes: SheetChangeSink): Promise<SheetHandled> {
	const names = document.workbook.definedNames

	if (keys.length === 0) return null

	const existing = new Set<string>()

	for (const entry of names) existing.add(nameKey(entry.sheet, entry.name))

	const deleted = new Set<string>()

	for (const key of keys) {
		const id = nameKey(key.scope, key.name)

		if (!existing.has(id)) return refusedName("missing")

		deleted.add(id)
	}

	if (!(await allSheets(document))) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	return editNames(document, null, current => current.filter(entry => !deleted.has(nameKey(entry.sheet, entry.name))), changes)
}

// A label cell's text as Excel takes it for a name: text as it is, a number or a date as it shows, a logical value;
// "" for an empty cell or an error.
function labelText(document: XlsxDocument, sheet: SheetId, row: number, col: number): string {
	const model = document.model(sheet)

	if (model === null) return ""

	const state = document.state(sheet, row, col)

	if (!state.present) return ""

	const shown = document.shownValue(model, row, col, state.kind, state.value, state.formula)

	if (typeof shown === "string") return shown.startsWith("'") ? shown.slice(1) : ""
	if (typeof shown === "boolean") return shown ? "TRUE" : "FALSE"
	if (typeof shown === "number") return document.formatNumber(state.style, shown)

	return ""
}

// names.fromSelection: Excel's Create from Selection.
export async function namesFromSelection(
	document: XlsxDocument,
	request: SheetCommandMap["names.fromSelection"],
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const { sheet, range, top, left, bottom, right } = request
	const entry = document.entry(sheet)

	if (entry?.kind !== "worksheet") return { refused: { reason: "unsupported", detail: "sheet" } }
	if (
		![range.startRow, range.startCol, range.endRow, range.endCol].every(Number.isInteger) ||
		range.startRow < 0 ||
		range.startCol < 0 ||
		range.endRow < range.startRow ||
		range.endCol < range.startCol ||
		range.endRow >= SHEET_MAX_ROWS ||
		range.endCol >= SHEET_MAX_COLS
	)
		return { refused: { reason: "tooLarge" } }

	// The cells the labels name: the range less its label rows and columns.
	const first = { row: range.startRow + (top ? 1 : 0), col: range.startCol + (left ? 1 : 0) }
	const last = { row: range.endRow - (bottom ? 1 : 0), col: range.endCol - (right ? 1 : 0) }

	if (!(top || left || bottom || right) || first.row > last.row || first.col > last.col) return refusedName("labels")

	const labels =
		((top ? 1 : 0) + (bottom ? 1 : 0)) * (last.col - first.col + 1) + ((left ? 1 : 0) + (right ? 1 : 0)) * (last.row - first.row + 1)

	if (labels > MAX_CREATED_NAMES) return { refused: { reason: "tooLarge" } }

	await document.ready(sheet)

	const prefix = `${quotedSheetName(entry.name)}!`
	const area = (startRow: number, startCol: number, endRow: number, endCol: number): string =>
		prefix +
		referenceText({
			kind: "cell",
			range: startRow !== endRow || startCol !== endCol,
			startRow,
			startCol,
			endRow,
			endCol,
			startRowAbs: true,
			startColAbs: true,
			endRowAbs: true,
			endColAbs: true
		})
	// By upper-case name: the first label of a name makes it.
	const made = new Map<string, { readonly name: string; readonly formula: string }>()
	const add = (label: string, formula: string): void => {
		const name = nameFromLabel(label)

		if (name !== null && !made.has(name.toUpperCase())) made.set(name.toUpperCase(), { name, formula })
	}

	for (let col = first.col; col <= last.col; col++) {
		if (top) add(labelText(document, sheet, range.startRow, col), area(first.row, col, last.row, col))
		if (bottom) add(labelText(document, sheet, range.endRow, col), area(first.row, col, last.row, col))
	}

	for (let row = first.row; row <= last.row; row++) {
		if (left) add(labelText(document, sheet, row, range.startCol), area(row, first.col, row, last.col))
		if (right) add(labelText(document, sheet, row, range.endCol), area(row, first.col, row, last.col))
	}

	if (made.size === 0) return refusedName("labels")
	if (!(await allSheets(document))) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	return editNames(
		document,
		null,
		current => {
			const out = current.slice()
			const pending = new Map(made)

			for (let k = 0; k < out.length; k++) {
				const named = out[k]

				if (named === undefined || named.sheet !== null) continue

				const replacing = pending.get(named.name.toUpperCase())

				if (replacing === undefined) continue

				pending.delete(named.name.toUpperCase())

				if (named.formula === replacing.formula) continue

				const next = nameWithFormula(named, replacing.formula)

				if (next === null) return null

				out[k] = next
			}

			for (const { name, formula } of pending.values()) out.push({ name, sheet: null, formula, hidden: false, source: null })

			return out
		},
		changes
	)
}

export const namesFeature = defineSheetFeature<XlsxDocument>({
	id: "names",
	commands: {
		"names.define": {
			info: { write: true },
			run: (context, command) => defineName(context.doc, command, context.changes)
		},
		"names.delete": {
			info: { write: true },
			run: (context, command) => deleteNames(context.doc, command.names, context.changes)
		},
		"names.fromSelection": {
			info: { write: true },
			run: (context, command) => namesFromSelection(context.doc, command, context.changes)
		}
	},
	queries: {
		"names.list": {
			run: (context, request) => {
				const names: SheetDefinedName[] = []

				for (const entry of context.doc.workbook.definedNames) {
					if (!entry.hidden) names.push({ name: entry.name, sheet: entry.sheet, formula: entry.formula })
					else if (request.hidden === true)
						names.push({ name: entry.name, sheet: entry.sheet, formula: entry.formula, hidden: true })
				}

				return names
			}
		}
	}
})
