import { partKey } from "../../opc/partNames"
import { releasePivotSnapshot, type PivotSnapshot } from "../../sheet/formula/functions/pivotData"
import type { PivotTable } from "../../sheet/pivot/compute"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId, type SheetRange } from "../../sheet/protocol"
import type { XlsxDocument } from "../edit/document"
import type { XlsxWorkbookModel } from "../model/types"
import { intersects } from "../refs/moveRefs"
import { lastSegment } from "../refs/plan"
import { MAX_SOURCE_CELLS, openPivot, partBytes, readSource, refreshedLayout, relationshipsOf, resolveSource, sheetTables } from "./open"
import { onPivotsMoved, onPivotsRemoved } from "./moves"
import { pivotArea, readPivotRecords, withDateFilters, type PivotDefinition } from "./parts"

// The workbook's pivot tables as GETPIVOTDATA reads them (sheet/formula/functions/pivotData.ts): each one's area and
// its records and layout. The areas are read when the tables are first needed; the records only once a formula calls
// GETPIVOTDATA (loadPivotRecords). A table read from the file takes the records its cache holds, as the table's cells
// show them; one whose cache is refreshed on load takes its source's as the file has it, which the source no longer
// gives once an edit since open may have changed it (sourceRecords; the table is unread then). One this app lays out or refreshes takes the records
// it was calculated from (feature.ts). A table whose records cannot be read (refused there, or a cache without them)
// has none: GETPIVOTDATA keeps the file's result for it.

export interface PivotEntry {
	readonly part: string
	// What the table covers: its body and its report filters (moved by structure edits).
	area: SheetRange
	// Its records and layout; null where they cannot be read, undefined until they are (loadPivotRecords).
	snapshot: PivotSnapshot | null | undefined
}

class PivotDirectory {
	// By sheet; null until loaded.
	sheets: Map<SheetId, readonly PivotEntry[]> | null = null
	loading: Promise<void> | null = null
	// How the records of each table read from the file are read, until they are (or the table is replaced).
	readonly unread = new Map<PivotEntry, (caches: Map<string, Promise<PivotTable | null>>) => Promise<PivotSnapshot | null>>()
	// Whether the records were read (loadPivotRecords).
	recordsRead = false
	reading: Promise<void> | null = null
}

const directories = new WeakMap<XlsxWorkbookModel, PivotDirectory>()

onPivotsMoved((workbook, sheet, moves) => {
	for (const entry of directories.get(workbook)?.sheets?.get(sheet) ?? []) {
		const move = moves.find(candidate => partKey(candidate.part) === partKey(entry.part))

		if (move !== undefined) entry.area = move.area
	}
})

// Tables a structure edit removed: out of the sheet's list (their records, unread, not read), back on its undo. A list
// read since the edit takes them back unread: GETPIVOTDATA keeps the file's results for them.
onPivotsRemoved((workbook, sheet, tables) => {
	const directory = directoryOf(workbook)
	const keys = new Set(tables.map(table => partKey(table.part)))
	const before = directory.sheets?.get(sheet)
	const readers = new Map<PivotEntry, (caches: Map<string, Promise<PivotTable | null>>) => Promise<PivotSnapshot | null>>()

	if (before !== undefined) {
		const after = before.filter(entry => !keys.has(partKey(entry.part)))

		for (const entry of before) {
			const read = directory.unread.get(entry)

			if (read === undefined || !keys.has(partKey(entry.part))) continue

			readers.set(entry, read)
			directory.unread.delete(entry)
		}

		if (after.length === 0) directory.sheets?.delete(sheet)
		else directory.sheets?.set(sheet, after)
	}

	return () => {
		const sheets = directory.sheets

		if (sheets === null) return

		if (before !== undefined) {
			sheets.set(sheet, before)

			for (const [entry, read] of readers) directory.unread.set(entry, read)

			return
		}

		const read = sheets.get(sheet) ?? []
		const back = tables
			.filter(table => !read.some(entry => partKey(entry.part) === partKey(table.part)))
			.map(table => ({ part: table.part, area: table.area, snapshot: null }))

		// First: before a table that could not be read, which may cover the sheet.
		if (back.length > 0) sheets.set(sheet, [...back, ...read])
	}
})

function directoryOf(workbook: XlsxWorkbookModel): PivotDirectory {
	let directory = directories.get(workbook)

	if (directory === undefined) {
		directory = new PivotDirectory()
		directories.set(workbook, directory)
	}

	return directory
}

// The records of a cache, read once per cache (tables may share one); null where it holds none or they cannot be read.
async function cacheRecords(
	document: XlsxDocument,
	cache: string,
	bytes: Uint8Array,
	definition: PivotDefinition
): Promise<PivotTable | null> {
	const relationship = (await relationshipsOf(document.workbook, cache)).find(
		candidate => !candidate.external && candidate.partName !== undefined && lastSegment(candidate.type) === "pivotCacheRecords"
	)
	const records = relationship?.partName === undefined ? null : await partBytes(document.workbook, relationship.partName)

	if (records === null) return null

	try {
		return readPivotRecords(bytes, records, definition.fieldNames, document.workbook.date1904, MAX_SOURCE_CELLS)
	} catch {
		return null
	}
}

// A table's source as the file has it, under its layout: null where it cannot be read or its fields are not the cache's
// (the layout names them by place).
async function sourceRecords(document: XlsxDocument, definition: PivotDefinition): Promise<PivotTable | null> {
	const where = await resolveSource(document, definition.source)

	if ("reason" in where) return null
	// Edited since open, results stored or shown in it that may follow from an edit, or a source table whose part an edit
	// rewrote (resized, renamed, its totals row toggled: no cell written): the source no longer holds what the table was
	// refreshed from. Results calculated before any edit (on open) are what the source gives as it was opened.
	const log = document.workbook.changes
	const calculated = log.calculatedIn(where.sheet)

	if (
		log.editedIn(where.sheet) ||
		(where.part !== null && log.parts.has(where.part)) ||
		(calculated !== null && intersects(calculated, where.range))
	)
		return null

	const read = await readSource(document, where.sheet, where.range, where.name)

	if ("reason" in read) return null

	const fields = read.table.fields
	const names = definition.fieldNames

	if (fields.length !== names.length || names.some((name, index) => name.trim().toLowerCase() !== fields[index]?.name.toLowerCase()))
		return null

	return read.table
}

// What covers a whole sheet: a table on it that cannot be read may be anywhere.
const WHOLE_SHEET: SheetRange = { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }

async function sheetEntries(document: XlsxDocument, directory: PivotDirectory, sheet: SheetId): Promise<PivotEntry[]> {
	const entries: PivotEntry[] = []
	let unread = false

	try {
		for (const part of await sheetTables(document, sheet)) {
			const open = await openPivot(document, sheet, part)

			if (open === null) {
				unread = true

				continue
			}

			const { definition, cache, cacheBytes } = open
			const entry: PivotEntry = { part, area: pivotArea(definition.location), snapshot: null }

			if (definition.refreshRefusal === null && cache !== null && cacheBytes !== null) {
				const key = `${definition.refreshOnLoad ? "source" : "cache"}:${partKey(cache)}`

				entry.snapshot = undefined
				directory.unread.set(entry, async caches => {
					let read = caches.get(key)

					if (read === undefined) {
						read = definition.refreshOnLoad
							? sourceRecords(document, definition)
							: cacheRecords(document, cache, cacheBytes, definition)
						caches.set(key, read)
					}

					const table = await read

					if (table === null) return null

					// Its cells show what a refresh of it does: the items its source gained hidden with the others.
					const layout = definition.refreshOnLoad ? refreshedLayout(document, open, table) : definition.layout

					return { table, layout: withDateFilters(layout, table, definition.dateFilters) }
				})
			}

			entries.push(entry)
		}
	} catch {
		unread = true
	}

	// Last, so the tables read are found first.
	if (unread) entries.push({ part: "", area: WHOLE_SHEET, snapshot: null })

	return entries
}

// Reads the workbook's pivot tables (once), their records left unread.
export async function loadPivotDirectory(document: XlsxDocument): Promise<void> {
	const directory = directoryOf(document.workbook)

	if (directory.sheets !== null) return

	directory.loading ??= (async () => {
		const sheets = new Map<SheetId, readonly PivotEntry[]>()

		for (const entry of document.worksheets()) {
			const entries = await sheetEntries(document, directory, entry.id)

			if (entries.length > 0) sheets.set(entry.id, entries)
		}

		directory.sheets = sheets
	})().finally(() => {
		directory.loading = null
	})

	await directory.loading
}

// Reads the tables' records (once): what GETPIVOTDATA needs known before the engine calculates a formula calling it.
export async function loadPivotRecords(document: XlsxDocument): Promise<void> {
	const directory = directoryOf(document.workbook)

	if (directory.recordsRead) return

	await loadPivotDirectory(document)

	directory.reading ??= (async () => {
		const caches = new Map<string, Promise<PivotTable | null>>()

		for (const [entry, read] of directory.unread) {
			const snapshot = await read(caches).catch(() => null)

			// Replaced meanwhile: it was let go unread (setPivotEntries).
			if (!directory.unread.has(entry)) continue

			directory.unread.delete(entry)
			entry.snapshot = snapshot
		}

		directory.recordsRead = true
	})().finally(() => {
		directory.reading = null
	})

	await directory.reading
}

// The pivot table covering a cell: null where none does; undefined where the tables are not loaded or the one there
// cannot be read (GETPIVOTDATA keeps the file's result).
export function pivotSnapshotAt(document: XlsxDocument, sheet: SheetId, row: number, col: number): PivotSnapshot | null | undefined {
	const sheets = directoryOf(document.workbook).sheets

	if (sheets === null) return undefined

	const entry = sheets
		.get(sheet)
		?.find(({ area }) => row >= area.startRow && row <= area.endRow && col >= area.startCol && col <= area.endCol)

	if (entry === undefined) return null

	return entry.snapshot ?? undefined
}

// A sheet's tables as loaded; undefined while the workbook's are not.
export function pivotEntries(document: XlsxDocument, sheet: SheetId): readonly PivotEntry[] | undefined {
	const sheets = directoryOf(document.workbook).sheets

	return sheets === null ? undefined : (sheets.get(sheet) ?? [])
}

// Sets a sheet's tables (loaded first).
export function setPivotEntries(document: XlsxDocument, sheet: SheetId, entries: readonly PivotEntry[]): void {
	const directory = directoryOf(document.workbook)
	const sheets = directory.sheets

	if (sheets === null) return

	for (const entry of sheets.get(sheet) ?? []) {
		if (entries.includes(entry)) continue

		// A table replaced before its records were read is never read (its parts may be written meanwhile): an undo
		// gives it back without records, the file's results kept.
		if (directory.unread.delete(entry)) entry.snapshot = null
		// What the tables replaced answered is let go (an undo gives it again, answered afresh).
		else if (entry.snapshot !== null && entry.snapshot !== undefined && !entries.some(next => next.snapshot === entry.snapshot))
			releasePivotSnapshot(entry.snapshot)
	}

	if (entries.length === 0) sheets.delete(sheet)
	else sheets.set(sheet, entries)
}
