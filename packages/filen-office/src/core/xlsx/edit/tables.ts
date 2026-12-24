import { partKey, relativeTarget } from "../../opc/partNames"
import { joinBytes } from "../../opc/pieces"
import { SHEET_MAX_ROWS, type SheetCommandMap, type SheetId, type SheetRange, type SheetRefusal } from "../../sheet/protocol"
import {
	defineSheetFeature,
	type SheetChangeSink,
	type SheetEditStep,
	type SheetHandled,
	type SheetReadContext,
	type SheetTileBuilder
} from "../../sheet/registry"
import { inGrid } from "../../sheet/data/tools"
import type { AutoFilterColumn } from "../../sheet/filter/autoFilter"
import { parseCellInput } from "../../sheet/input/cellInput"
import { builtInTableStyle, type SheetTableLayout, type SheetTablesLayout } from "../../sheet/tables"
import { formulaTranslator, rewriteFormula } from "../../sheet/refs/formulaRefs"
import { isNameChar } from "../../sheet/refs/scan"
import { type Slicing } from "../../slicing"
import { XmlEditor, XmlError, decodeUtf8, encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import { resolveStructured, type SheetTable } from "../../ods/convert/structured"
import { AnnotationWrites, DECLARATION, freePartName, partFolder } from "../comments/parts"
import type { SheetStore } from "../model/store"
import { decodeXstring, xstringAttribute } from "../model/strings"
import { CellKind, FormulaKind, type XlsxSheetModel } from "../model/types"
import { RefRefused } from "../refs/catalogue"
import { childByLocal, childElements, editMarkup } from "../refs/markup"
import { intersects } from "../refs/moveRefs"
import { slicerSource } from "../refs/parts"
import { formatRef, parseRef } from "../refs/sqref"
import { refState } from "../refs/state"
import { rewriteStructured } from "../refs/structured"
import { tablePart, withoutTableParts, type TableInfo } from "../refs/tables"
import { drawnSlicerCaches, partsOfType } from "../slicers/drawn"
import { SLICER_CACHE_TYPE } from "../slicers/parts"
import { namespacesOf, relationshipType } from "../write/namespaces"
import { setCells } from "./cells"
import type { XlsxDocument } from "./document"
import { filterOff, loadTables, sheetFilterRange, sheetTables, type FilterTable } from "./filter"
import { usedIds } from "./sheetCopy"
import { shiftCells } from "./shiftCells"
import { hiddenRowsChanged, tableStylesTile } from "./tableLook"
import { meetsPivot } from "./sort"

// Excel's Format as Table (Ctrl+T, Insert > Table) and Table Design > Convert to Range (support.microsoft.com, "Create
// and format tables", "Convert an Excel table to a range of data"); Calc's Define Range with an autofilter is the
// nearest it has. A new table (ECMA-376 Part 1 §18.5.1.2) takes the next free id and "TableN" name, filter buttons
// and the default style; its header row names its columns: the first row's texts, made unique ("Name2"), a blank
// one "ColumnN", the header cells written as those texts. Without a header row, one of "ColumnN" names is inserted
// above the cells (the cells below shift down). A table cannot overlap another table, merged cells, a multi-cell
// array formula or a pivot table; the sheet's own autofilter over it is turned off first. Converting a table back
// makes its cells plain: its filter is turned off, the part goes, and structured references to it in cell formulas
// become the cell references they name, in other tables' column and totals formulas too (one that names a row of it is
// taken out); one named elsewhere (a defined name, a conditional format, a validation, a pivot table's source) or read
// by a slicer still shown is refused.

const TABLE_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"
// Excel's default for a new table.
const DEFAULT_STYLE = "TableStyleMedium2"

function refused(reason: SheetRefusal["reason"], detail?: string): { refused: SheetRefusal } {
	return { refused: detail === undefined ? { reason } : { reason, detail } }
}

// Steps run one after another as one: undone last first. Refused part way, what ran is undone.
export class Steps {
	private readonly list: SheetEditStep[] = []

	async add(handled: SheetHandled, changes: SheetChangeSink): Promise<SheetRefusal | null> {
		if (handled === null) return null

		if ("refused" in handled) {
			await this.rollback(changes)

			return handled.refused
		}

		this.list.push(handled)

		return null
	}

	push(step: SheetEditStep): void {
		this.list.push(step)
	}

	async rollback(changes: SheetChangeSink): Promise<void> {
		for (let k = this.list.length - 1; k >= 0; k--) await this.list[k]?.undo(changes)

		this.list.length = 0
	}

	step(): SheetHandled {
		const list = this.list.slice()

		if (list.length === 0) return null

		return {
			bytes: list.reduce((sum, step) => sum + step.bytes, 0),
			undo: async changes => {
				for (let k = list.length - 1; k >= 0; k--) await list[k]?.undo(changes)
			},
			redo: async changes => {
				for (const step of list) await step.redo(changes)
			}
		}
	}
}

// An input cells.set reads as exactly `text`.
function textInput(text: string): string {
	const parsed = parseCellInput(text)

	return parsed.type === "value" && parsed.value === text ? text : `'${text}`
}

// The header row's column names, and the cells to write so the row shows them. `fromCells`: the names are the
// row's texts; else every column is "ColumnN", N from its place in the table (`position`: startCol's, from 0).
// `reserved`: upper-case names other columns already hold.
function headerNames(
	document: XlsxDocument,
	model: XlsxSheetModel,
	row: number,
	startCol: number,
	endCol: number,
	fromCells: boolean,
	reserved: ReadonlySet<string> = new Set(),
	position = 0
): { readonly names: string[]; readonly writes: { readonly col: number; readonly input: string }[] } {
	const store = model.store as SheetStore
	const taken = new Set<string>(reserved)
	const names: string[] = []
	const writes: { col: number; input: string }[] = []
	const texts: string[] = []

	for (let col = startCol; col <= endCol; col++)
		texts.push(fromCells ? document.cellView(model.id, row, col).text.replace(/\r\n?/g, "\n") : "")

	for (const text of texts) if (text !== "") taken.add(text.toUpperCase())

	const used = new Set<string>(reserved)
	// The number each base name's next try starts at: every number below it was found taken, and stays so (the sets
	// only grow), so each base's search resumes rather than restarts.
	const next = new Map<string, number>()
	let blank = 1

	for (let k = 0; k < texts.length; k++) {
		const text = texts[k] ?? ""
		let name = text

		if (name === "") {
			let n = Math.max(blank, position + k + 1)

			for (; ; n++) {
				name = `Column${String(n)}`

				if (!taken.has(name.toUpperCase()) && !used.has(name.toUpperCase())) break
			}

			blank = n + 1
		} else if (used.has(name.toUpperCase())) {
			const base = text.toUpperCase()
			let n = next.get(base) ?? 2

			for (; ; n++) {
				name = `${text}${String(n)}`

				if (!taken.has(name.toUpperCase()) && !used.has(name.toUpperCase())) break
			}

			next.set(base, n + 1)
		}

		used.add(name.toUpperCase())
		names.push(name)

		const col = startCol + k
		const slot = store.locate(row, col)
		const kind = slot < 0 ? CellKind.EMPTY : store.kind(slot)
		const plain =
			slot >= 0 &&
			store.formula(slot) < 0 &&
			(kind === CellKind.SHARED_STRING || kind === CellKind.INLINE_STRING) &&
			document.stringOf(model, kind, store.value(slot)) === name

		if (!plain) writes.push({ col, input: textInput(name) })
	}

	return { names, writes }
}

function tableMarkup(main: string, id: number, name: string, ref: SheetRange, columns: readonly string[]): string {
	const range = formatRef(ref)
	const items = columns.map((column, k) => `<tableColumn id="${String(k + 1)}" name="${xstringAttribute(column)}"/>`).join("")

	return (
		`${DECLARATION}<table xmlns="${main}" id="${String(id)}" name="${escapeAttribute(name)}" displayName="${escapeAttribute(name)}" ` +
		`ref="${range}" totalsRowShown="0"><autoFilter ref="${range}"/><tableColumns count="${String(columns.length)}">${items}` +
		`</tableColumns><tableStyleInfo name="${DEFAULT_STYLE}" showFirstColumn="0" showLastColumn="0" showRowStripes="1" ` +
		'showColumnStripes="0"/></table>'
	)
}

// The tableParts section with a tablePart for relationship `id` added.
function withTablePart(markup: string, id: string, prefix: string, relationships: string): string {
	const p = prefix === "" ? "" : `${prefix}:`
	const part = `<${p}tablePart xmlns:r="${relationships}" r:id="${escapeAttribute(id)}"/>`

	if (markup === "") return `<${p}tableParts count="1">${part}</${p}tableParts>`

	const { document } = editMarkup(encodeUtf8(markup), "section tableParts")
	const editor = new XmlEditor(document)
	const root = document.documentElement()
	let count = 1

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) count++

	editor.append(root, part)
	editor.setAttribute(root, "count", String(count))

	return decodeUtf8(editor.serialize())
}

// Why nothing of the sheet but plain cells may lie over `ref`, or null.
async function overlapRefusal(
	document: XlsxDocument,
	model: XlsxSheetModel,
	ref: SheetRange,
	tables: readonly FilterTable[]
): Promise<SheetRefusal | null> {
	if (tables.some(table => intersects(table.info.ref, ref))) return { reason: "structureLocked", detail: "tableOverlap" }

	for (let k = 0; k + 3 < model.merges.length; k += 4) {
		const merge = {
			startRow: model.merges[k] ?? 0,
			startCol: model.merges[k + 1] ?? 0,
			endRow: model.merges[k + 2] ?? 0,
			endCol: model.merges[k + 3] ?? 0
		}

		if (intersects(merge, ref)) return { reason: "merged" }
	}

	const formulas = model.store.formulas

	for (let id = 0; id < formulas.length; id++) {
		const kind = formulas.kind(id)
		const formula = formulas.formula(id)

		if (kind !== FormulaKind.ARRAY && kind !== FormulaKind.DATA_TABLE) continue
		if (formula.ref === null || !intersects(formula.ref, ref)) continue
		// A dynamic array's spill may lie in a table only as one cell's result.
		if (kind === FormulaKind.ARRAY && formula.cellMetadata >= 0) return { reason: "arrayFormula", detail: "table" }
		if (formula.ref.startRow !== formula.ref.endRow || formula.ref.startCol !== formula.ref.endCol)
			return { reason: "arrayFormula", detail: "table" }
	}

	return (await meetsPivot(document, model, ref)) ? { reason: "pivot" } : null
}

export async function createTable(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	header: boolean,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	if (!inGrid(range)) return refused("tooLarge")

	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return refused("unsupported", "sheet")

	const model = await document.ready(sheet, slicing)

	if (model.protection !== null) return refused("protectedSheet", "table")

	// The table's range once made: a header row inserted above the cells, and a data row below a header row alone.
	let ref: SheetRange = header ? range : { ...range, endRow: range.endRow + 1 }

	if (ref.endRow === ref.startRow) ref = { ...ref, endRow: ref.endRow + 1 }
	if (ref.endRow >= SHEET_MAX_ROWS) return refused("tooLarge")

	const workbook = document.workbook
	const steps = new Steps()

	try {
		const tables = await loadTables(document, model)
		const refusal = await overlapRefusal(document, model, header ? ref : range, tables)

		if (refusal !== null) return { refused: refusal }

		const own = sheetFilterRange(document, model)

		if (own !== null && intersects(own, ref)) {
			const failed = await steps.add(await filterOff(document, model, null, changes), changes)

			if (failed !== null) return { refused: failed }
		}

		if (!header) {
			const failed = await steps.add(
				await shiftCells(
					document,
					sheet,
					{ startRow: range.startRow, endRow: range.startRow, startCol: range.startCol, endCol: range.endCol },
					"insert",
					"rows",
					changes,
					slicing
				),
				changes
			)

			if (failed !== null) return { refused: failed }
		}

		const { names, writes } = headerNames(document, model, ref.startRow, ref.startCol, ref.endCol, header)

		if (writes.length > 0) {
			const failed = await steps.add(
				await setCells(
					document,
					sheet,
					{
						rows: Uint32Array.from(writes, () => ref.startRow),
						cols: Uint16Array.from(writes, write => write.col),
						inputs: writes.map(write => write.input),
						// Read as textInput wrote them, whatever the session's locale.
						canonical: new Uint8Array(writes.length).fill(1)
					},
					changes,
					undefined,
					slicing
				),
				changes
			)

			if (failed !== null) return { refused: failed }
		}

		const used = await usedIds(workbook)
		let name = ""

		for (let n = 1; ; n++) {
			name = `Table${String(n)}`

			if (!used.names.has(name.toUpperCase())) break
		}

		const part = freePartName(workbook, n => `${partFolder(workbook)}tables/table${String(n)}.xml`)
		const parts = new AnnotationWrites(workbook)

		await workbook.parts.relationships(model.part)

		const relationship = parts.addRelationship(model.part, {
			type: relationshipType(workbook.strict, "table"),
			target: relativeTarget(model.part, part)
		})
		const section = refState(workbook).sectionMarkup(model, "tableParts")

		parts.setPart(
			part,
			TABLE_CONTENT_TYPE,
			encodeUtf8(tableMarkup(namespacesOf(workbook.strict).main, used.table + 1, name, ref, names))
		)
		parts.setSection(model, "tableParts", [
			withTablePart(section[0] ?? "", relationship.id, model.prefix, namespacesOf(workbook.strict).relationships)
		])

		const report = (sink: SheetChangeSink): void => {
			document.structureChanged()
			sink.layout(sheet)
			sink.look(sheet, ref)
		}

		report(changes)
		steps.push(parts.step(report))
	} catch (error) {
		if (error instanceof RefRefused) {
			await steps.rollback(changes)

			return { refused: error.refusal }
		}

		throw error
	}

	return steps.step()
}

// Whether `text` names the table `upper` (its upper-case name) before a bracket.
function namesTable(text: string, upper: string): boolean {
	const folded = text.toUpperCase()

	for (let at = folded.indexOf(`${upper}[`); at >= 0; at = folded.indexOf(`${upper}[`, at + 1))
		if (at === 0 || !isNameChar(folded.charCodeAt(at - 1))) return true

	return false
}

// Whether a pivot cache reads the table by name (worksheetSource name, a consolidation's rangeSet name).
async function pivotReads(document: XlsxDocument, upper: string): Promise<boolean> {
	const workbook = document.workbook
	const reads = (bytes: Uint8Array): boolean => {
		for (const match of decodeUtf8(bytes).matchAll(/<(?:\w+:)?(worksheetSource|rangeSet)\b[^>]*\sname="([^"]*)"[^>]*>/g)) {
			// A range of another workbook (r:id) names nothing here.
			if (match[1] === "rangeSet" && /\s\w+:id="/.test(match[0])) continue
			if (decodeXstring(match[2] ?? "").toUpperCase() === upper) return true
		}

		return false
	}

	for (const part of workbook.parts.parts()) {
		if (!part.contentType.toLowerCase().endsWith("pivotcachedefinition+xml")) continue

		const bytes = await refState(workbook).partBytes(part.name)

		if (bytes !== null && reads(bytes)) return true
	}

	for (const write of workbook.changes.parts.values())
		if (
			write !== null &&
			write.contentType.toLowerCase().endsWith("pivotcachedefinition+xml") &&
			reads(await joinBytes(await write.write(workbook)))
		)
			return true

	return false
}

// Whether the table part has parts of its own (a query table's).
async function ownsParts(document: XlsxDocument, info: TableInfo): Promise<boolean> {
	const workbook = document.workbook

	return workbook.parts.get(info.part) !== undefined && (await workbook.parts.relationships(info.part)).all.some(item => !item.external)
}

// Whether the table's rows and columns are bound to a source beyond its cells: a tableType other than "worksheet"
// (§18.18.80 ST_TableType: a query table's, an XML map's) or parts of its own. Their fields and maps name its
// columns and its header row, so neither is changed here.
async function boundTable(document: XlsxDocument, info: TableInfo): Promise<boolean> {
	const xml = tablePart(info.bytes)
	const type = xml === null ? undefined : xml.attribute(xml.documentElement(), "tableType")

	return (type !== undefined && type !== "worksheet") || (await ownsParts(document, info))
}

// Whether a slicer some sheet still shows filters the table, by one of `columns` (their ids; null: by any).
async function slicerReads(document: XlsxDocument, table: TableInfo, columns: ReadonlySet<number> | null): Promise<boolean> {
	const state = refState(document.workbook)
	const caches: string[] = []

	for (const part of partsOfType(document, SLICER_CACHE_TYPE)) {
		const bytes = await state.partBytes(part)
		const source = bytes === null ? null : slicerSource(bytes, part).table

		if (source !== null && source.id === table.id && (columns === null || columns.has(source.column))) caches.push(partKey(part))
	}

	if (caches.length === 0) return false

	const drawn = await drawnSlicerCaches(document)

	return caches.some(cache => drawn.has(cache))
}

// Another table's part (on the sheet named `sheet`) with its column and totals formulas naming the converted table as
// cell references: null when none names it. A formula for a whole column cannot say "this row" of cells that are no
// table's: that one is taken out, as is a custom total that cannot be said.
function withoutTableNamed(other: FilterTable, sheet: string, map: ReadonlyMap<string, SheetTable>, upper: string): Uint8Array | null {
	const { xml, editor, root } = partEdit(other)
	const { ref, totalsRows } = other.info
	const gone = new Map([[upper, { deleted: true } as const]])

	columnNodes(xml, root).forEach((node, k) => {
		for (const [local, row] of [
			["calculatedColumnFormula", -1],
			["totalsRowFormula", totalsRows > 0 ? ref.endRow : -1]
		] as const) {
			const formula = childByLocal(xml, node, local)
			const text = formula < 0 ? "" : xml.textContent(formula)

			// resolveStructured gives null for a formula that does not name the table, too.
			if (!namesTable(text, upper) || rewriteStructured(text, null, gone) === text) continue

			const resolved = resolveStructured(text, map, { sheet, row, col: ref.startCol + k }, upper)

			if (resolved !== null) {
				editor.setText(formula, resolved)

				continue
			}

			editor.remove(formula)

			if (local === "totalsRowFormula" && xml.attribute(node, "totalsRowFunction") === "custom")
				editor.removeAttribute(node, "totalsRowFunction")
		}
	})

	return editor.changed ? editor.serialize() : null
}

export async function tableToRange(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const model = await document.ready(sheet, slicing)

	if (model.protection !== null) return refused("protectedSheet", "table")

	const workbook = document.workbook
	const steps = new Steps()

	try {
		const table = (await loadTables(document, model)).find(
			candidate =>
				row >= candidate.info.ref.startRow &&
				row <= candidate.info.ref.endRow &&
				col >= candidate.info.ref.startCol &&
				col <= candidate.info.ref.endCol
		)

		if (table === undefined) return refused("unsupported", "noTable")

		const info = table.info
		const upper = decodeXstring(info.name).toUpperCase()

		// Formulas anywhere may name it.
		await document.readyAllSheets(slicing)

		if (!document.allReady) return refused("structureLocked", "unreadSheet")

		if (workbook.definedNames.some(defined => namesTable(defined.formula, upper))) return refused("structureLocked", "definedNames")
		if (await pivotReads(document, upper)) return refused("pivot")
		if (await slicerReads(document, info, null)) return refused("structureLocked", "slicerSources")

		const state = refState(workbook)

		// A table with parts of its own (a query table) goes only with them.
		if (await ownsParts(document, info)) return refused("structureLocked", "queryTable")

		const sheetTable: SheetTable = {
			name: decodeXstring(info.name),
			sheet: document.entry(sheet)?.name ?? "",
			ref: info.ref,
			headerRows: info.headerRows,
			totalsRows: info.totalsRows,
			columns: info.columns.map(column => decodeXstring(column.name))
		}
		const map = new Map([[upper, sheetTable]])
		// The cells whose formulas name it, per sheet, with their formulas as cell references.
		const rewrites = new Map<SheetId, { rows: number[]; cols: number[]; inputs: string[] }>()
		// The other tables whose stored formulas name it, their parts rewritten.
		const tableParts: { readonly info: TableInfo; readonly bytes: Uint8Array }[] = []

		for (const entry of workbook.sheets) {
			const other = entry.model

			if (other === null || entry.kind !== "worksheet") continue

			for (const candidate of await loadTables(document, other)) {
				const bytes = candidate.info.part === info.part ? null : withoutTableNamed(candidate, entry.name, map, upper)

				if (bytes !== null) tableParts.push({ info: candidate.info, bytes })
			}

			for (const name of ["conditionalFormatting", "dataValidations", "extLst"])
				if (state.sectionMarkup(other, name).some(markup => namesTable(markup, upper))) return refused("structureLocked", name)

			const store = other.store as SheetStore

			if (store.rowExtent === 0 || store.colExtent === 0) continue

			let arrayRefusal = false

			store.forEachCell({ startRow: 0, startCol: 0, endRow: store.rowExtent - 1, endCol: store.colExtent - 1 }, (r, c, slot) => {
				const id = store.formula(slot)

				if (id < 0) return

				const text = document.formulaText(other, id, r, c)

				if (!text.includes("[")) return

				const resolved = resolveStructured(text, map, { sheet: entry.name, row: r, col: c }, upper)

				if (resolved === null || resolved === text) return

				const kind = store.formulas.kind(id)

				if (kind === FormulaKind.ARRAY || kind === FormulaKind.DATA_TABLE) {
					arrayRefusal = true

					return
				}

				let list = rewrites.get(entry.id)

				if (list === undefined) {
					list = { rows: [], cols: [], inputs: [] }
					rewrites.set(entry.id, list)
				}

				list.rows.push(r)
				list.cols.push(c)
				list.inputs.push(`=${resolved}`)
			})

			if (arrayRefusal) return refused("arrayFormula")
		}

		const failed = await steps.add(await filterOff(document, model, table, changes), changes)

		if (failed !== null) return { refused: failed }

		const parts = new AnnotationWrites(workbook)
		const ids = new Set([info.relationship])

		parts.removeRelationship(model.part, info.relationship)
		parts.setSection(
			model,
			"tableParts",
			state.sectionMarkup(model, "tableParts").map(markup => withoutTableParts(markup, ids))
		)
		parts.removePart(info.part, info.contentType)

		for (const other of tableParts) parts.setPart(other.info.part, other.info.contentType, other.bytes)

		const report = (sink: SheetChangeSink): void => {
			document.structureChanged()
			sink.layout(sheet)
			sink.look(sheet, info.ref)
		}

		report(changes)
		steps.push(parts.step(report))

		for (const [target, list] of rewrites) {
			const written = await steps.add(
				await setCells(
					document,
					target,
					{
						rows: Uint32Array.from(list.rows),
						cols: Uint16Array.from(list.cols),
						inputs: list.inputs,
						canonical: new Uint8Array(list.inputs.length).fill(1)
					},
					changes,
					undefined,
					slicing
				),
				changes
			)

			if (written !== null) return { refused: written }
		}
	} catch (error) {
		if (error instanceof RefRefused) {
			await steps.rollback(changes)

			return { refused: error.refusal }
		}

		throw error
	}

	return steps.step()
}

// --- Table Design: resize, style and style options, header and totals rows ---
//
// As Excel's Table Design tab (support.microsoft.com, "Resize a table by adding or removing rows and columns", "Total
// the data in an Excel table", "Format an Excel table"). Resizing keeps the table's first row and must overlap it;
// columns it gains take their header cells' texts as names (made unique, a blank one "ColumnN") and those it loses
// go only when no formula names them and no slicer still shown filters by them. Rows it gains below take the
// calculated columns' formulas. A table showing a totals row keeps its rows: the totals row is turned off first. The
// totals row, turned on, takes the row below (the cells there shift down when any holds something) and shows each
// column's remembered total (totalsRowLabel, totalsRowFunction as SUBTOTAL over the column, totalsRowFormula), else
// "Total" in the first column and a sum (a count for a column of no numbers) in the last; turned off, its cells are
// cleared and the totals are remembered. The header row, turned off, is cleared and its filter buttons go; turned
// on, it takes the row above (the table shifts down when that row is not free) and shows the column names with
// filter buttons. A table bound to a query or an XML map is neither resized nor given or rid of its header row. A
// filter is kept through a resize.

// SUBTOTAL's function numbers leaving hidden rows out, by totalsRowFunction (§18.18.86 ST_TotalsRowFunction).
const SUBTOTAL: Readonly<Record<string, number>> = {
	average: 101,
	countNums: 102,
	count: 103,
	max: 104,
	min: 105,
	stdDev: 107,
	sum: 109,
	var: 110
}

function within(range: SheetRange, row: number, col: number): boolean {
	return row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol
}

function sameRange(a: SheetRange, b: SheetRange): boolean {
	return a.startRow === b.startRow && a.endRow === b.endRow && a.startCol === b.startCol && a.endCol === b.endCol
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a === b) return true
	if (a.length !== b.length) return false

	for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false

	return true
}

// A structured reference to a table's column: its name escaped ('[, '], '#, ''), in an inner bracket when it holds
// more than letters, digits and underscores.
export function columnReference(table: string, column: string): string {
	const escaped = column.replace(/['[\]#]/g, "'$&")

	return /^[\p{L}\p{N}_]+$/u.test(column) ? `${table}[${escaped}]` : `${table}[[${escaped}]]`
}

interface PartEdit {
	readonly xml: XmlDocument
	readonly editor: XmlEditor
	readonly root: number
	// The root's prefix with its colon, "" for none.
	readonly p: string
}

function partEdit(table: FilterTable): PartEdit {
	const xml = editMarkup(table.info.bytes, `table ${table.info.part}`).document
	const root = xml.documentElement()
	const prefix = xml.prefix(root)

	return { xml, editor: new XmlEditor(xml), root, p: prefix === "" ? "" : `${prefix}:` }
}

function columnNodes(xml: XmlDocument, root: number): number[] {
	const container = childByLocal(xml, root, "tableColumns")

	return container < 0 ? [] : childElements(xml, container).filter(node => xml.localName(node) === "tableColumn")
}

// The table part as it now is (an earlier step may have rewritten or moved it).
async function reread(document: XlsxDocument, model: XlsxSheetModel, part: string): Promise<FilterTable> {
	const table = (await loadTables(document, model)).find(candidate => candidate.info.part === part)

	if (table === undefined) throw new RefRefused("structureLocked", "tables")

	return table
}

// The table part's new bytes as a step; `area` repainted forward and back.
function writeTablePart(
	document: XlsxDocument,
	sheet: SheetId,
	table: FilterTable,
	bytes: Uint8Array,
	area: SheetRange,
	steps: Steps,
	changes: SheetChangeSink
): void {
	const parts = new AnnotationWrites(document.workbook)

	parts.setPart(table.info.part, table.info.contentType, bytes)

	const report = (sink: SheetChangeSink): void => {
		document.structureChanged()
		sink.layout(sheet)
		sink.look(sheet, area)
	}

	report(changes)
	steps.push(parts.step(report))
}

interface CellWrite {
	readonly row: number
	readonly col: number
	readonly input: string
}

async function writeCells(
	document: XlsxDocument,
	sheet: SheetId,
	writes: readonly CellWrite[],
	steps: Steps,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetRefusal | null> {
	if (writes.length === 0) return null

	return steps.add(
		await setCells(
			document,
			sheet,
			{
				rows: Uint32Array.from(writes, write => write.row),
				cols: Uint16Array.from(writes, write => write.col),
				inputs: writes.map(write => write.input),
				// Read as written, whatever the session's locale.
				canonical: new Uint8Array(writes.length).fill(1)
			},
			changes,
			undefined,
			slicing
		),
		changes
	)
}

// Whether the slot holds a value or a formula.
function filled(store: SheetStore, slot: number): boolean {
	return store.kind(slot) !== CellKind.EMPTY || store.formula(slot) >= 0
}

// Clears of the cells of `range` that hold something.
function clearing(model: XlsxSheetModel, range: SheetRange): CellWrite[] {
	const store = model.store as SheetStore
	const out: CellWrite[] = []

	store.forEachCell(range, (row, col, slot) => {
		if (filled(store, slot)) out.push({ row, col, input: "" })
	})

	return out
}

// Whether `band` holds anything but empty cells: a value, a formula, a merge or another table.
function bandBusy(model: XlsxSheetModel, band: SheetRange, others: readonly FilterTable[]): boolean {
	if (others.some(table => intersects(table.info.ref, band))) return true

	for (let k = 0; k + 3 < model.merges.length; k += 4) {
		const merge = {
			startRow: model.merges[k] ?? 0,
			startCol: model.merges[k + 1] ?? 0,
			endRow: model.merges[k + 2] ?? 0,
			endCol: model.merges[k + 3] ?? 0
		}

		if (intersects(merge, band)) return true
	}

	return clearing(model, band).length > 0
}

// Runs a table design edit on the table holding the cell; a refusal part way undoes what ran.
async function designEdit(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	changes: SheetChangeSink,
	slicing: Slicing | undefined,
	edit: (model: XlsxSheetModel, table: FilterTable, tables: readonly FilterTable[], steps: Steps) => Promise<SheetRefusal | null>
): Promise<SheetHandled> {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return refused("unsupported", "sheet")

	const model = await document.ready(sheet, slicing)

	if (model.protection !== null) return refused("protectedSheet", "table")

	const steps = new Steps()

	try {
		const tables = await loadTables(document, model)
		const table = tables.find(candidate => within(candidate.info.ref, row, col))

		if (table === undefined) return refused("unsupported", "noTable")

		const refusal = await edit(model, table, tables, steps)

		if (refusal !== null) {
			await steps.rollback(changes)

			return { refused: refusal }
		}
	} catch (error) {
		if (error instanceof RefRefused) {
			await steps.rollback(changes)

			return { refused: error.refusal }
		}

		throw error
	}

	return steps.step()
}

export function styleTable(
	document: XlsxDocument,
	command: SheetCommandMap["table.style"],
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	return designEdit(document, command.sheet, command.row, command.col, changes, slicing, async (_model, table, _tables, steps) => {
		const { xml, editor, root, p } = partEdit(table)
		const node = childByLocal(xml, root, "tableStyleInfo")
		const current = node < 0 ? undefined : xml.attribute(node, "name")
		const style = command.style

		// A style the workbook defines (styles.xml tableStyles) is kept, not chosen.
		if (style !== undefined && style !== null && style !== current && !builtInTableStyle(style))
			return { reason: "unsupported", detail: "tableStyle" }

		const flags: [string, boolean | undefined][] = [
			["showFirstColumn", command.firstColumn],
			["showLastColumn", command.lastColumn],
			["showRowStripes", command.rowStripes],
			["showColumnStripes", command.columnStripes]
		]

		if (node >= 0) {
			if (style === null) editor.removeAttribute(node, "name")
			else if (style !== undefined) editor.setAttribute(node, "name", style)

			for (const [name, value] of flags)
				if (value !== undefined && xml.attribute(node, name) !== (value ? "1" : "0"))
					editor.setAttribute(node, name, value ? "1" : "0")
		} else {
			const named = style === undefined || style === null ? "" : ` name="${escapeAttribute(style)}"`
			const markup = `<${p}tableStyleInfo${named}${flags.map(([name, value]) => ` ${name}="${value === true ? "1" : "0"}"`).join("")}/>`
			const extension = childByLocal(xml, root, "extLst")

			if (extension >= 0) editor.insertBefore(extension, markup)
			else editor.append(root, markup)
		}

		const bytes = editor.serialize()

		// Compared as written without an edit: the part as stored, or with another encoding declared.
		if (!sameBytes(bytes, new XmlEditor(xml).serialize()))
			writeTablePart(document, command.sheet, table, bytes, table.info.ref, steps, changes)

		return null
	})
}

// Whether a column's data cells hold a number.
function numericColumn(model: XlsxSheetModel, table: TableInfo, col: number): boolean {
	const store = model.store as SheetStore
	const startRow = table.ref.startRow + table.headerRows
	const endRow = table.ref.endRow - table.totalsRows
	let numeric = false

	if (endRow >= startRow)
		store.forEachCell({ startRow, endRow, startCol: col, endCol: col }, (_row, _col, slot) => {
			if (store.kind(slot) === CellKind.NUMBER) numeric = true
		})

	return numeric
}

export function tableTotals(
	document: XlsxDocument,
	command: SheetCommandMap["table.totals"],
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const sheet = command.sheet

	return designEdit(document, sheet, command.row, command.col, changes, slicing, async (model, found, tables, steps) => {
		const shown = found.info.totalsRows > 0

		if (shown === command.show) return null

		if (!command.show) {
			const ref = found.info.ref
			const totals = { ...ref, startRow: ref.endRow - found.info.totalsRows + 1 }
			const { editor, root } = partEdit(found)

			editor.removeAttribute(root, "totalsRowCount")
			editor.setAttribute(root, "ref", formatRef({ ...ref, endRow: totals.startRow - 1 }))
			writeTablePart(document, sheet, found, editor.serialize(), ref, steps, changes)

			return writeCells(document, sheet, clearing(model, totals), steps, changes, slicing)
		}

		const below = { ...found.info.ref, startRow: found.info.ref.endRow + 1, endRow: found.info.ref.endRow + 1 }

		if (below.startRow >= SHEET_MAX_ROWS) return { reason: "tooLarge" }

		let table = found

		if (
			bandBusy(
				model,
				below,
				tables.filter(other => other !== found)
			)
		) {
			const failed = await steps.add(await shiftCells(document, sheet, below, "insert", "rows", changes, slicing), changes)

			if (failed !== null) return failed

			table = await reread(document, model, found.info.part)
		}

		const info = table.info
		const { xml, editor, root } = partEdit(table)
		const nodes = columnNodes(xml, root)
		const totals = nodes.map(node => {
			const formula = childByLocal(xml, node, "totalsRowFormula")

			return {
				fn: xml.attribute(node, "totalsRowFunction") ?? "none",
				label: xml.attribute(node, "totalsRowLabel"),
				formula: formula < 0 ? undefined : xml.textContent(formula)
			}
		})

		// None remembered: Excel's first total row.
		if (!totals.some(total => total.fn !== "none" || total.label !== undefined)) {
			const last = nodes.length - 1
			const first = nodes[0]
			const end = nodes[last]

			if (last > 0 && first !== undefined) {
				editor.setAttribute(first, "totalsRowLabel", "Total")
				totals[0] = { fn: "none", label: "Total", formula: undefined }
			}

			if (end !== undefined) {
				const fn = numericColumn(model, info, info.ref.startCol + last) ? "sum" : "count"

				editor.setAttribute(end, "totalsRowFunction", fn)
				totals[last] = { fn, label: undefined, formula: undefined }
			}
		}

		const ref = { ...info.ref, endRow: info.ref.endRow + 1 }

		editor.setAttribute(root, "totalsRowCount", "1")
		editor.removeAttribute(root, "totalsRowShown")
		editor.setAttribute(root, "ref", formatRef(ref))
		writeTablePart(document, sheet, table, editor.serialize(), ref, steps, changes)

		const name = decodeXstring(info.name)
		const writes: CellWrite[] = []

		totals.forEach((total, k) => {
			const col = ref.startCol + k
			const column = info.columns[k]

			if (col > ref.endCol || column === undefined) return

			const code = SUBTOTAL[total.fn]
			let input: string | null = null

			if (total.fn === "custom") input = total.formula === undefined ? null : `=${total.formula}`
			else if (code !== undefined) input = `=SUBTOTAL(${String(code)},${columnReference(name, decodeXstring(column.name))})`
			else if (total.label !== undefined) input = textInput(decodeXstring(total.label))

			if (input !== null) writes.push({ row: ref.endRow, col, input })
		})

		return writeCells(document, sheet, writes, steps, changes, slicing)
	})
}

export function tableHeader(
	document: XlsxDocument,
	command: SheetCommandMap["table.header"],
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const sheet = command.sheet

	return designEdit(document, sheet, command.row, command.col, changes, slicing, async (model, found, tables, steps) => {
		const shown = found.info.headerRows > 0

		if (shown === command.show) return null
		if (await boundTable(document, found.info)) return { reason: "structureLocked", detail: "queryTable" }

		let table = found

		if (!command.show) {
			// Its filter goes with its buttons: rows it hides are shown.
			if (table.filter !== null) {
				const failed = await steps.add(await filterOff(document, model, table, changes), changes)

				if (failed !== null) return failed

				table = await reread(document, model, found.info.part)
			}

			const ref = table.info.ref
			const header = { ...ref, endRow: ref.startRow + table.info.headerRows - 1 }
			const { xml, editor, root } = partEdit(table)
			const filter = childByLocal(xml, root, "autoFilter")

			if (filter >= 0) editor.remove(filter)

			editor.setAttribute(root, "headerRowCount", "0")
			editor.setAttribute(root, "ref", formatRef({ ...ref, startRow: header.endRow + 1 }))
			writeTablePart(document, sheet, table, editor.serialize(), ref, steps, changes)

			// Cleared once no longer the table's: a header cell's text is its column's name.
			return writeCells(document, sheet, clearing(model, header), steps, changes, slicing)
		}

		const above = { ...table.info.ref, startRow: table.info.ref.startRow - 1, endRow: table.info.ref.startRow - 1 }

		if (
			above.startRow < 0 ||
			bandBusy(
				model,
				above,
				tables.filter(other => other !== found)
			)
		) {
			if (table.info.ref.endRow + 1 >= SHEET_MAX_ROWS) return { reason: "tooLarge" }

			const band = { ...table.info.ref, endRow: table.info.ref.startRow }
			const failed = await steps.add(await shiftCells(document, sheet, band, "insert", "rows", changes, slicing), changes)

			if (failed !== null) return failed

			table = await reread(document, model, found.info.part)
		}

		const info = table.info
		const ref = { ...info.ref, startRow: info.ref.startRow - 1 }
		const writes: CellWrite[] = []

		info.columns.forEach((column, k) => {
			const name = decodeXstring(column.name).replace(/\r\n?/g, "\n")

			if (ref.startCol + k <= ref.endCol && name !== "")
				writes.push({ row: ref.startRow, col: ref.startCol + k, input: textInput(name) })
		})

		// Written before the row is the table's: a header cell's text may not change.
		const failed = await writeCells(document, sheet, writes, steps, changes, slicing)

		if (failed !== null) return failed

		const { xml, editor, root, p } = partEdit(table)

		editor.removeAttribute(root, "headerRowCount")
		editor.setAttribute(root, "ref", formatRef(ref))

		if (childByLocal(xml, root, "autoFilter") < 0)
			editor.prepend(root, `<${p}autoFilter ref="${formatRef({ ...ref, endRow: ref.endRow - info.totalsRows })}"/>`)

		writeTablePart(document, sheet, table, editor.serialize(), ref, steps, changes)

		return null
	})
}

export function tableFilter(
	document: XlsxDocument,
	command: SheetCommandMap["table.filter"],
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const sheet = command.sheet

	return designEdit(document, sheet, command.row, command.col, changes, slicing, async (model, table, _tables, steps) => {
		if ((table.filter !== null) === command.show) return null
		if (!command.show) return steps.add(await filterOff(document, model, table, changes), changes)
		// Filter buttons sit in the header row.
		if (table.info.headerRows <= 0) return { reason: "unsupported", detail: "tableHeader" }

		const { editor, root, p } = partEdit(table)
		const ref = table.info.ref

		editor.prepend(root, `<${p}autoFilter ref="${formatRef({ ...ref, endRow: ref.endRow - table.info.totalsRows })}"/>`)
		writeTablePart(document, sheet, table, editor.serialize(), ref, steps, changes)

		return null
	})
}

// Whether a formula's text holds a bracketed name among `names` (upper case): a column it may name. Generous: a
// column of another table with the same name counts too.
function bracketNames(text: string, names: ReadonlySet<string>): boolean {
	if (!text.includes("[")) return false

	for (const match of text.matchAll(/\[([^[\]]*)\]/g)) {
		const name = (match[1] ?? "")
			.replace(/^\s*@\s*/, "")
			.replace(/'(.)/g, "$1")
			.toUpperCase()

		if (names.has(name)) return true
	}

	return false
}

// Why the table's columns `names` (upper case) cannot go: a formula, defined name, conditional format, validation
// or table formula may name them. Null when none does.
async function columnsNamed(
	document: XlsxDocument,
	table: FilterTable,
	names: ReadonlySet<string>,
	slicing?: Slicing
): Promise<SheetRefusal | null> {
	await document.readyAllSheets(slicing)

	if (!document.allReady) return { reason: "structureLocked", detail: "unreadSheet" }

	const workbook = document.workbook
	const named: SheetRefusal = { reason: "structureLocked", detail: "tableColumn" }

	if (bracketNames(decodeUtf8(table.info.bytes), names)) return named
	if (workbook.definedNames.some(defined => bracketNames(defined.formula, names))) return named

	const state = refState(workbook)

	for (const entry of workbook.sheets) {
		const other = entry.model

		if (other === null || entry.kind !== "worksheet") continue

		for (const section of ["conditionalFormatting", "dataValidations", "extLst"])
			if (state.sectionMarkup(other, section).some(markup => bracketNames(markup, names))) return named

		const store = other.store as SheetStore

		if (store.rowExtent === 0 || store.colExtent === 0) continue

		let found = false

		store.forEachCell({ startRow: 0, startCol: 0, endRow: store.rowExtent - 1, endCol: store.colExtent - 1 }, (row, col, slot) => {
			const id = store.formula(slot)

			if (!found && id >= 0 && bracketNames(document.formulaText(other, id, row, col), names)) found = true
		})

		if (found) return named
	}

	return null
}

// A table's sort state (§18.3.1.92) over its new data rows `body`: its conditions on the columns kept follow the rows,
// the others go; the state goes with its last condition, or when it sorted left to right.
// `parent`: the table, or its autoFilter (CT_AutoFilter holds a sortState too, as LibreOffice writes it).
function resizeSort(xml: XmlDocument, editor: XmlEditor, parent: number, body: SheetRange): void {
	const sort = childByLocal(xml, parent, "sortState")

	if (sort < 0) return

	const value = xml.attribute(sort, "columnSort")

	if (body.endRow < body.startRow || value === "1" || value === "true") {
		editor.remove(sort)

		return
	}

	let kept = 0

	for (const condition of childElements(xml, sort)) {
		if (xml.localName(condition) !== "sortCondition") continue

		const ref = parseRef(xml.attribute(condition, "ref") ?? "")

		if (ref === null || ref.startCol < body.startCol || ref.endCol > body.endCol) {
			editor.remove(condition)

			continue
		}

		kept++
		editor.setAttribute(condition, "ref", formatRef({ ...ref, startRow: body.startRow, endRow: body.endRow }))
	}

	if (kept === 0) editor.remove(sort)
	else editor.setAttribute(sort, "ref", formatRef(body))
}

// The rows of a column looked at, from each end, to find the row its stored formula reads from.
const BASE_ROWS = 500

// A formula with its references' row numbers left out: what a column's cells share whichever row each reads from.
function withoutRows(formula: string): string {
	return formula.replace(/([A-Z]\$?)\d+/gi, "$1")
}

// A formula with every reference lost, as deleting the cells it reads leaves it: what a stored formula that lost some
// of its references still shares with the column's cells.
function withoutReferences(formula: string): string {
	return rewriteFormula(formula, ref => (ref.area === null ? undefined : null))
}

// A calculated column's formula with the row its relative references read from, `rows` its data rows as they are: the
// first data row (as Excel stores it), unless its cells say otherwise. Files saved after rows were inserted or deleted
// at the first data row may hold the formula as a later row's cell had it, or with the deleted row's references as
// #REF!: then the last two cells of that formula that agree say it, or else the last one of the stored formula's shape
// (for lost references: one that still has them and is the stored formula otherwise, before one that lost them too).
function columnFormula(
	document: XlsxDocument,
	model: XlsxSheetModel,
	rows: { readonly start: number; readonly end: number },
	col: number,
	formula: string
): { readonly formula: string; readonly row: number } {
	const stored = { formula, row: rows.start }
	const lost = formula.includes("#REF!")
	const translate = formulaTranslator(formula)

	// Without relative rows it reads the same from every row.
	if (!lost && translate(1, 0) === formula) return stored

	const store = model.store as SheetStore
	const textAt = (row: number): string | null => {
		const slot = store.locate(row, col)
		const id = slot < 0 ? -1 : store.formula(slot)

		return id < 0 ? null : document.formulaText(model, id, row, col)
	}

	if (!lost)
		for (let row = rows.start; row <= Math.min(rows.end, rows.start + BASE_ROWS - 1); row++) {
			const text = textAt(row)

			if (text !== null && text === translate(row - rows.start, 0)) return stored
		}

	const shape = withoutRows(formula)
	const remnant = lost ? withoutReferences(formula) : null
	let intact: typeof stored | null = null
	let last: typeof stored | null = null
	let below: typeof stored | null = null

	for (let row = rows.end; row >= Math.max(rows.start, rows.end - BASE_ROWS + 1); row--) {
		const text = textAt(row)

		if (text === null) continue

		const same = withoutRows(text) === shape

		if (same) last ??= { formula: text, row }
		if (lost ? text.includes("#REF!") : !same) continue
		if (below !== null && formulaTranslator(text)(below.row - row, 0) === below.formula) return below
		if (intact === null && remnant !== null && withoutReferences(text) === remnant) intact = { formula: text, row }

		below = { formula: text, row }
	}

	return intact ?? last ?? stored
}

export function resizeTable(
	document: XlsxDocument,
	command: SheetCommandMap["table.resize"],
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const { sheet, range } = command

	if (!inGrid(range)) return Promise.resolve(refused("tooLarge"))

	return designEdit(document, sheet, command.row, command.col, changes, slicing, async (model, found, tables, steps) => {
		const old = found.info.ref

		if (sameRange(range, old)) return null
		if (await boundTable(document, found.info)) return { reason: "structureLocked", detail: "queryTable" }
		// Its header row stays where it is (Excel: "the headers must remain in the same row").
		if (range.startRow !== old.startRow || !intersects(range, old)) return { reason: "structureLocked", detail: "tableResize" }
		// A header row and a totals row keep a data row between them.
		if (range.endRow - range.startRow + 1 < found.info.headerRows + found.info.totalsRows + 1)
			return { reason: "structureLocked", detail: "tableRows" }
		if (found.info.totalsRows > 0 && range.endRow !== old.endRow) return { reason: "structureLocked", detail: "tableTotals" }

		const others = tables.filter(other => other !== found)
		const overlap = await overlapRefusal(document, model, range, others)

		if (overlap !== null) return overlap

		const kept = found.info.columns.filter((_, k) => old.startCol + k >= range.startCol && old.startCol + k <= range.endCol)
		const removed = found.info.columns.filter((_, k) => old.startCol + k < range.startCol || old.startCol + k > range.endCol)

		if (kept.length === 0) return { reason: "structureLocked", detail: "tableResize" }

		if (removed.length > 0) {
			const named = await columnsNamed(
				document,
				found,
				new Set(removed.map(column => decodeXstring(column.name).toUpperCase())),
				slicing
			)

			if (named !== null) return named
			if (await slicerReads(document, found.info, new Set(removed.map(column => column.id))))
				return { reason: "structureLocked", detail: "slicerSources" }
		}

		const own = sheetFilterRange(document, model)

		if (own !== null && intersects(own, range)) {
			const failed = await steps.add(await filterOff(document, model, null, changes), changes)

			if (failed !== null) return failed
		}

		let table = found
		const buttons = table.filter !== null
		const working = (column: AutoFilterColumn): boolean => column.criteria !== null || column.unknown
		// A filter is kept, its range following the table's (as Excel keeps it when a table grows); rows gained show until
		// it is applied again. Rows it hides that would leave the table, or a column filtered that would go, would stay
		// hidden with nothing to show them: then it is turned off first, the rows it hid shown.
		const shown = table.filter
		const stranded =
			shown !== null &&
			shown.columns.some(
				column =>
					working(column) &&
					(range.endRow < old.endRow ||
						shown.ref.startCol + column.colId < range.startCol ||
						shown.ref.startCol + column.colId > range.endCol)
			)

		if (stranded) {
			const failed = await steps.add(await filterOff(document, model, table, changes), changes)

			if (failed !== null) return failed

			table = await reread(document, model, found.info.part)
		}

		// The new columns' names, each side of those kept.
		const header = table.info.headerRows > 0
		const reserved = new Set(kept.map(column => decodeXstring(column.name).toUpperCase()))
		const firstKept = Math.max(range.startCol, old.startCol)
		const lastKept = Math.min(range.endCol, old.endCol)
		const left =
			range.startCol < firstKept
				? headerNames(document, model, range.startRow, range.startCol, firstKept - 1, header, reserved)
				: { names: [], writes: [] }

		for (const name of left.names) reserved.add(name.toUpperCase())

		const right =
			range.endCol > lastKept
				? headerNames(document, model, range.startRow, lastKept + 1, range.endCol, header, reserved, lastKept + 1 - range.startCol)
				: { names: [], writes: [] }

		if (header) {
			const failed = await writeCells(
				document,
				sheet,
				[...left.writes, ...right.writes].map(write => ({ row: range.startRow, col: write.col, input: write.input })),
				steps,
				changes,
				slicing
			)

			if (failed !== null) return failed
		}

		const { xml, editor, root, p } = partEdit(table)
		const width = range.endCol - range.startCol + 1
		const filterRange = { ...range, endRow: range.endRow - table.info.totalsRows }
		const filter = childByLocal(xml, root, "autoFilter")

		editor.setAttribute(root, "ref", formatRef(range))

		if (filter >= 0) {
			const delta = old.startCol - range.startCol

			editor.setAttribute(filter, "ref", formatRef(filterRange))

			for (const column of childElements(xml, filter)) {
				if (xml.localName(column) !== "filterColumn") continue

				const id = Number(xml.attribute(column, "colId") ?? "0") + delta

				if (id < 0 || id >= width) editor.remove(column)
				else if (delta !== 0) editor.setAttribute(column, "colId", String(id))
			}
		} else if (buttons && header) {
			editor.prepend(root, `<${p}autoFilter ref="${formatRef(filterRange)}"/>`)
		}

		const body = { ...range, startRow: range.startRow + table.info.headerRows, endRow: filterRange.endRow }

		resizeSort(xml, editor, root, body)

		if (filter >= 0) resizeSort(xml, editor, filter, body)

		const nodes = columnNodes(xml, root)
		const removedIds = new Set(removed.map(column => column.id))
		const keptNodes = nodes.filter(node => !removedIds.has(Number(xml.attribute(node, "id") ?? "0")))
		let next = table.info.columns.reduce((highest, column) => Math.max(highest, column.id), 0)
		const columnMarkup = (names: readonly string[]): string =>
			names.map(name => `<${p}tableColumn id="${String(++next)}" name="${xstringAttribute(name)}"/>`).join("")

		for (const node of nodes) if (!keptNodes.includes(node)) editor.remove(node)

		const firstNode = keptNodes[0]
		const lastNode = keptNodes[keptNodes.length - 1]

		if (firstNode === undefined || lastNode === undefined) return { reason: "structureLocked", detail: "tableResize" }
		if (left.names.length > 0) editor.insertBefore(firstNode, columnMarkup(left.names))
		if (right.names.length > 0) editor.insertAfter(lastNode, columnMarkup(right.names))

		const container = childByLocal(xml, root, "tableColumns")

		editor.setAttribute(container, "count", String(width))

		// Rows gained below take the calculated columns' formulas, in cells left empty.
		const fills: { col: number; formula: string }[] = []

		keptNodes.forEach(node => {
			const formula = childByLocal(xml, node, "calculatedColumnFormula")

			if (formula < 0 || xml.attribute(formula, "array") === "1") return

			const index = table.info.columns.findIndex(column => String(column.id) === xml.attribute(node, "id"))

			if (index >= 0) fills.push({ col: old.startCol + index, formula: xml.textContent(formula) })
		})

		const area = {
			startRow: range.startRow,
			endRow: Math.max(range.endRow, old.endRow),
			startCol: Math.min(range.startCol, old.startCol),
			endCol: Math.max(range.endCol, old.endCol)
		}

		writeTablePart(document, sheet, table, editor.serialize(), area, steps, changes)

		const gained = { start: old.endRow - table.info.totalsRows + 1, end: range.endRow - table.info.totalsRows }
		const store = model.store as SheetStore
		const writes: CellWrite[] = []

		if (gained.start <= gained.end)
			for (const fill of fills) {
				const rows = { start: old.startRow + table.info.headerRows, end: gained.start - 1 }
				const { formula, row: base } = columnFormula(document, model, rows, fill.col, fill.formula)
				const translate = formulaTranslator(formula)

				for (let row = gained.start; row <= gained.end; row++) {
					const slot = store.locate(row, fill.col)

					if (slot < 0 || !filled(store, slot)) writes.push({ row, col: fill.col, input: `=${translate(row - base, 0)}` })
				}
			}

		return writeCells(document, sheet, writes, steps, changes, slicing)
	})
}

// The style options of a table's part, read once per version of its bytes.
const designs = new WeakMap<FilterTable, Omit<SheetTableLayout, "name" | "range" | "headerRows" | "totalsRows">>()

function designOf(table: FilterTable): Omit<SheetTableLayout, "name" | "range" | "headerRows" | "totalsRows"> {
	const known = designs.get(table)

	if (known !== undefined) return known

	let xml: XmlDocument | null = null

	try {
		xml = parseXml(table.info.bytes)
	} catch (error) {
		if (!(error instanceof XmlError)) throw error
	}

	const root = xml === null ? -1 : xml.documentElement()
	const node = xml === null ? -1 : childByLocal(xml, root, "tableStyleInfo")
	const flag = (name: string): boolean => {
		const value = xml === null || node < 0 ? undefined : xml.attribute(node, name)

		return value === "1" || value === "true"
	}
	const design = {
		style: xml === null || node < 0 ? null : (xml.attribute(node, "name") ?? null),
		firstColumn: flag("showFirstColumn"),
		lastColumn: flag("showLastColumn"),
		rowStripes: flag("showRowStripes"),
		columnStripes: flag("showColumnStripes"),
		filter: table.filter !== null
	}

	designs.set(table, design)

	return design
}

function tablesLayout(context: SheetReadContext<XlsxDocument>, sheet: SheetId): SheetTablesLayout | undefined {
	const model = context.doc.model(sheet)

	if (model === null) return undefined

	const tables = sheetTables(context.doc, model)

	if (tables.length === 0) return undefined

	return {
		tables: tables.map(table => ({
			name: decodeXstring(table.info.name),
			range: table.info.ref,
			headerRows: table.info.headerRows,
			totalsRows: table.info.totalsRows,
			...designOf(table)
		}))
	}
}

// The tile's cells in the sheet's tables, drawn with their table styles.
function tablesTile(context: SheetReadContext<XlsxDocument>, tile: SheetTileBuilder): void {
	const model = context.doc.model(tile.sheet)

	if (model === null) return

	const tables = sheetTables(context.doc, model)

	if (tables.length === 0) return

	tableStylesTile(
		context.doc,
		model,
		tile,
		tables.map(table => ({
			ref: table.info.ref,
			headerRows: Math.max(0, table.info.headerRows),
			totalsRows: Math.max(0, table.info.totalsRows),
			...designOf(table)
		}))
	)
}

// Rows hidden or shown: the bodies of the tables banded by rows are drawn again, their stripes following the rows shown.
function tablesShownRows(context: SheetReadContext<XlsxDocument>, sheet: SheetId, add: (sheet: SheetId, range: SheetRange) => void): void {
	const model = context.doc.model(sheet)

	if (model === null) return

	const banded = sheetTables(context.doc, model).filter(table => {
		const design = designOf(table)

		return design.style !== null && design.rowStripes
	})

	if (banded.length === 0 || !hiddenRowsChanged(model)) return

	for (const table of banded) add(sheet, table.info.ref)
}

export const tablesFeature = defineSheetFeature<XlsxDocument>({
	id: "tables",
	commands: {
		"table.create": {
			info: { write: true },
			run: (context, command) =>
				createTable(context.doc, command.sheet, command.range, command.header, context.changes, context.slicing)
		},
		"table.toRange": {
			info: { write: true },
			run: (context, command) => tableToRange(context.doc, command.sheet, command.row, command.col, context.changes, context.slicing)
		},
		"table.resize": {
			info: { write: true },
			run: (context, command) => resizeTable(context.doc, command, context.changes, context.slicing)
		},
		"table.style": {
			info: { write: true },
			run: (context, command) => styleTable(context.doc, command, context.changes, context.slicing)
		},
		"table.header": {
			info: { write: true },
			run: (context, command) => tableHeader(context.doc, command, context.changes, context.slicing)
		},
		"table.totals": {
			info: { write: true },
			run: (context, command) => tableTotals(context.doc, command, context.changes, context.slicing)
		},
		"table.filter": {
			info: { write: true },
			run: (context, command) => tableFilter(context.doc, command, context.changes, context.slicing)
		}
	},
	ready: async (context, sheet) => {
		const model = await context.doc.ready(sheet, context.slicing, context.signal)

		try {
			const tables = await loadTables(context.doc, model)

			// Tiles built before the parts landed are drawn again with their styles.
			return { ranges: tables.map(table => table.info.ref), layout: tables.length > 0 }
		} catch (error) {
			if (error instanceof RefRefused) return { ranges: [] }

			throw error
		}
	},
	tiles: tablesTile,
	layoutDependents: tablesShownRows,
	layout: { tables: tablesLayout }
})
