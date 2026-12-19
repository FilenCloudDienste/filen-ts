import { readsExternal } from "../../sheet/formula/externalValues"
import { SHEET_MAX_COLS, type SheetId } from "../../sheet/protocol"
import { externalReferenceSpans } from "../../sheet/refs/formulaRefs"
import { defineSheetFeature, type SheetChangeSink, type SheetEditStep, type SheetHandled } from "../../sheet/registry"
import { decodeUtf8 } from "../../xml/index"
import { ChangeLog } from "../model/changes"
import { FormulaTable } from "../model/formulas"
import type { SheetStore } from "../model/store"
import { CellKind, FormulaKind, type XlsxSheetModel } from "../model/types"
import { externalReferenceIds, externalReferencesMarkup, readExternalLinks, type XlsxExternalLink } from "../read/externalLinks"
import { RefRefused } from "../refs/catalogue"
import { refState } from "../refs/state"
import { sharedString, writeLogged } from "./cells"
import type { XlsxDocument } from "./document"
import { CellLog, type CellState } from "./history"

// Excel's Data ▸ Edit Links and Calc's Edit ▸ Links to External Files: the workbook's links to other workbooks listed
// (where each points, whether the file keeps values of it, how many formulas read it), and a link broken: every cell
// formula reading it becomes the value it shows, and the link itself goes once nothing in the workbook reads it. A
// source is never opened or fetched: formulas reading one calculate from the values the file keeps of it.

declare module "../../sheet/protocol" {
	interface SheetQueryMap {
		"externalLinks.list": { request: Record<string, never>; result: readonly SheetExternalLink[] }
	}

	interface SheetCommandMap {
		// `book`: what a formula's brackets name ([1]).
		"externalLinks.break": { readonly book: string }
	}
}

export interface SheetExternalLink {
	readonly book: string
	// Another workbook, a DDE or an OLE link (neither is ever updated), or a link this app cannot read.
	readonly kind: "workbook" | "dde" | "ole" | "unknown"
	// Where it points, as the file writes it; null when it names none.
	readonly source: string | null
	// The source's sheets the file names.
	readonly sheets: readonly string[]
	// Whether the file keeps values of the source (what formulas reading it calculate from).
	readonly values: boolean
	// Cell formulas reading it.
	readonly formulas: number
}

// Calls `visit` with each cell formula on the workbook's worksheets that refers to another workbook, its books as
// named by its brackets. A shared formula's text is read once, by its master.
async function eachExternalFormula(
	document: XlsxDocument,
	visit: (sheet: SheetId, model: XlsxSheetModel, row: number, col: number, id: number, books: ReadonlySet<string>) => void
): Promise<void> {
	await document.readyAllSheets()

	for (const entry of document.workbook.sheets) {
		const model = entry.model

		if (entry.kind !== "worksheet" || model === null) continue

		const store = model.store as SheetStore
		const formulas = store.formulas
		const judged = new Map<number, ReadonlySet<string>>()
		const booksOf = (id: number): ReadonlySet<string> => {
			if (formulas instanceof FormulaTable && !formulas.holdsBracket(id)) return NO_BOOKS

			return new Set(externalReferenceSpans(formulas.text(id)).map(span => span.book))
		}

		for (const block of store.blocks) {
			if (block.formulas === null) continue

			for (let i = 0; i < block.rowCount; i++) {
				const row = block.firstRow + (block.rows[i] ?? 0)

				for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++) {
					const id = block.formulas[k] ?? -1

					if (id < 0) continue

					const kind = formulas.kind(id)
					let books: ReadonlySet<string>

					if (kind === FormulaKind.SHARED_CHILD || kind === FormulaKind.SHARED_MASTER) {
						const shared = formulas.sharedIndex(id)
						const known = judged.get(shared)

						if (known === undefined) {
							const master = formulas instanceof FormulaTable ? formulas.master(shared) : id

							books = master >= 0 ? booksOf(master) : NO_BOOKS
							judged.set(shared, books)
						} else books = known
					} else books = booksOf(id)

					if (books.size > 0) visit(entry.id, model, row, block.cols[k] ?? 0, id, books)
				}
			}
		}
	}
}

const NO_BOOKS: ReadonlySet<string> = new Set()

async function listLinks(document: XlsxDocument): Promise<SheetExternalLink[]> {
	const links = await readExternalLinks(document.workbook)

	if (links.length === 0) return []

	const counts = new Map<string, number>()

	await eachExternalFormula(document, (_sheet, _model, _row, _col, _id, books) => {
		for (const book of books) counts.set(book, (counts.get(book) ?? 0) + 1)
	})

	return links.map(link => ({
		book: link.book,
		kind: link.kind,
		source: link.source,
		sheets: link.values?.sheets ?? [],
		values: link.values !== null && link.values.data.some(data => data !== undefined),
		formulas: counts.get(link.book) ?? 0
	}))
}

// A formula cell as the value it shows, in its own format.
function valueState(document: XlsxDocument, model: XlsxSheetModel, row: number, col: number): CellState {
	const state = document.state(model.id, row, col)
	const shown = document.shownValue(model, row, col, state.kind, state.value, state.formula)
	const style = state.style

	if (typeof shown === "number") return { present: true, kind: CellKind.NUMBER, value: shown, style, formula: -1, shown: undefined }
	if (typeof shown === "boolean")
		return { present: true, kind: CellKind.BOOLEAN, value: shown ? 1 : 0, style, formula: -1, shown: undefined }
	if (typeof shown === "string" && shown.startsWith("'"))
		return {
			present: true,
			kind: CellKind.SHARED_STRING,
			value: sharedString(document, shown.slice(1)),
			style,
			formula: -1,
			shown: undefined
		}
	if (typeof shown === "string")
		return { present: true, kind: CellKind.ERROR, value: model.store.strings.intern(shown), style, formula: -1, shown: undefined }

	return { present: true, kind: CellKind.EMPTY, value: 0, style, formula: -1, shown: undefined }
}

// Whether anything but the cells' formulas refers to link `book`: a defined name, a worksheet's other markup
// (conditional formats, validations, their extensions), a table (its calculated column and totals row formulas), a
// chart or a drawing. Markup another edit rewrites counts as referring to it.
async function readOutsideCells(document: XlsxDocument, book: string): Promise<boolean> {
	const workbook = document.workbook
	const needle = `[${book}]`

	if (workbook.definedNames.some(name => readsExternal(name.formula, book))) return true

	const state = refState(workbook)

	for (const entry of workbook.sheets) {
		const model = entry.model

		if (model === null) continue

		for (const name of new Set(model.sections.map(section => section.name))) {
			if (name === "sheetData") continue

			try {
				if (state.sectionMarkup(model, name).some(markup => markup.includes(needle))) return true
			} catch (error) {
				if (error instanceof RefRefused) return true

				throw error
			}
		}
	}

	for (const part of workbook.parts.parts()) {
		const type = part.contentType.toLowerCase()

		if (!type.includes("drawingml.chart") && !type.endsWith("drawing+xml") && !type.endsWith("spreadsheetml.table+xml")) continue

		try {
			const bytes = await state.partBytes(part.name)

			if (bytes !== null && decodeUtf8(bytes).includes(needle)) return true
		} catch (error) {
			if (error instanceof RefRefused) return true

			throw error
		}
	}

	return false
}

// The link removed from the workbook (its externalReference, relationship and part): only the last one, as the
// others' numbers in formulas follow their positions.
async function removeLink(document: XlsxDocument, link: XlsxExternalLink): Promise<{ apply(): void; revert(): void } | null> {
	const workbook = document.workbook
	const markup = externalReferencesMarkup(workbook)
	const ids = externalReferenceIds(markup)

	if (ids.length !== Number(link.book) || ids[ids.length - 1] !== link.relationship || link.part === "") return null
	if (await readOutsideCells(document, link.book)) return null

	const state = refState(workbook)
	const element = new RegExp(
		`<(?:[\\w.-]+:)?externalReference\\b[^>]*?\\s[\\w.-]+:id\\s*=\\s*["']${escapeRegExp(link.relationship)}["'][^>]*?(?:/>|>\\s*</(?:[\\w.-]+:)?externalReference>)`
	)
	const without = ids.length === 1 ? "" : markup.replace(element, "")

	if (ids.length > 1 && without === markup) return null

	const values = document.externalBooks?.get(link.book)

	return {
		apply: () => {
			state.setWorkbookSection("externalReferences", without)
			workbook.changes.removeRelationship(workbook.workbookPart, link.relationship)
			workbook.changes.removePart(link.part)
			document.externalBooks?.delete(link.book)
		},
		revert: () => {
			state.setWorkbookSection("externalReferences", markup)

			const changes = workbook.changes

			if (changes instanceof ChangeLog) changes.restoreRelationship(workbook.workbookPart, link.relationship)

			changes.restorePart(link.part)

			if (values !== undefined) document.externalBooks?.set(link.book, values)
		}
	}
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// externalLinks.break: Excel's Break Link.
async function breakLink(document: XlsxDocument, book: string, changes: SheetChangeSink): Promise<SheetHandled> {
	const link = (await readExternalLinks(document.workbook)).find(candidate => candidate.book === book)

	if (link === undefined) return { refused: { reason: "unsupported", detail: "externalLink" } }
	if (!document.allReady) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	// By sheet, the cells to write as values (key row * SHEET_MAX_COLS + col): each formula reading the link, an
	// array formula's whole range.
	const bySheet = new Map<SheetId, { model: XlsxSheetModel; keys: Set<number> }>()
	let locked = false

	await eachExternalFormula(document, (sheet, model, row, col, id, books) => {
		if (!books.has(book)) return

		let entry = bySheet.get(sheet)

		if (entry === undefined) {
			entry = { model, keys: new Set() }
			bySheet.set(sheet, entry)
		}

		const formula = model.store.formulas.formula(id)
		const ref = formula.kind === FormulaKind.ARRAY ? formula.ref : null
		const area = ref ?? { startRow: row, startCol: col, endRow: row, endCol: col }

		for (let r = area.startRow; r <= area.endRow; r++)
			for (let c = area.startCol; c <= area.endCol; c++) {
				if (document.locked(sheet, r, c)) locked = true

				entry.keys.add(r * SHEET_MAX_COLS + c)
			}
	})

	if (locked) return { refused: { reason: "protectedSheet" } }

	const removal = await removeLink(document, link)

	if (bySheet.size === 0 && removal === null) return null

	const steps: SheetEditStep[] = []

	for (const [sheet, { model, keys }] of bySheet) {
		const ordered = [...keys].sort((a, b) => a - b)
		const rows = ordered.map(key => Math.floor(key / SHEET_MAX_COLS))
		const cols = ordered.map(key => key % SHEET_MAX_COLS)
		const states = ordered.map((_, i) => valueState(document, model, rows[i] ?? 0, cols[i] ?? 0))

		steps.push(await writeLogged(document, sheet, rows, cols, states, new CellLog(), changes, undefined))
	}

	removal?.apply()

	return {
		bytes: steps.reduce((total, step) => total + step.bytes, 0),
		undo: async sink => {
			removal?.revert()

			for (const step of steps.slice().reverse()) await step.undo(sink)
		},
		redo: async sink => {
			for (const step of steps) await step.redo(sink)

			removal?.apply()
		}
	}
}

export const externalLinksFeature = defineSheetFeature<XlsxDocument>({
	id: "externalLinks",
	commands: {
		"externalLinks.break": {
			info: { write: true },
			run: async (context, command) => {
				await context.doc.readyAllSheets(context.slicing, context.signal)

				return breakLink(context.doc, command.book, context.changes)
			}
		}
	},
	queries: {
		"externalLinks.list": {
			run: context => listLinks(context.doc)
		}
	}
})
