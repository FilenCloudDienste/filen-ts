import { sameBytes } from "../../docx/write/bytes"
import { partKey } from "../../opc/partNames"
import type { Relationship } from "../../opc/relationships"
import { pivotTable, type PivotTable } from "../../sheet/pivot/compute"
import { SHEET_MAX_COLS, type SheetId, type SheetRange, type SheetRefusal } from "../../sheet/protocol"
import { referenceText, sameSheet } from "../../sheet/refs/formulaRefs"
import { documentCells } from "../charts/cells"
import type { XlsxDocument } from "../edit/document"
import type { XlsxWorkbookModel } from "../model/types"
import { RefRefused } from "../refs/catalogue"
import { lastSegment } from "../refs/plan"
import { liveRelationships, refState } from "../refs/state"
import "./protocol"
import { cacheFieldKeys, readPivotDefinition, type PivotDefinition, type PivotSourceRef } from "./parts"

// A workbook's pivot table parts as read for the pivot tables feature (feature.ts) and GETPIVOTDATA (directory.ts):
// the tables a sheet relates to, their definitions and caches, and the cells of their sources.

// A source larger than this is refused (cells read).
export const MAX_SOURCE_CELLS = 4_000_000

export async function relationshipsOf(workbook: XlsxWorkbookModel, part: string): Promise<Relationship[]> {
	let read: readonly Relationship[] = []

	// A part an edit added has its relationships in the change log alone.
	const known = workbook.parts.get(part)

	if (known !== undefined && known.source !== null)
		try {
			read = (await workbook.parts.relationships(part)).all
		} catch {
			read = []
		}

	return liveRelationships(workbook, part, read)
}

// The pivot table parts a sheet relates to.
export async function sheetTables(document: XlsxDocument, sheet: SheetId): Promise<string[]> {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return []

	const model = entry.model ?? (await document.ready(sheet))
	const relationships = liveRelationships(document.workbook, entry.part, model.relationships.all)

	return relationships.flatMap(relationship =>
		!relationship.external && relationship.partName !== undefined && lastSegment(relationship.type) === "pivotTable"
			? [relationship.partName]
			: []
	)
}

export async function partBytes(workbook: XlsxWorkbookModel, part: string): Promise<Uint8Array | null> {
	try {
		return await refState(workbook).partBytes(part)
	} catch (error) {
		if (error instanceof RefRefused) return null

		throw error
	}
}

// The cache a table part relates to.
export async function cacheRelation(workbook: XlsxWorkbookModel, table: string): Promise<string | null> {
	const relationship = (await relationshipsOf(workbook, table)).find(
		candidate => !candidate.external && candidate.partName !== undefined && lastSegment(candidate.type) === "pivotCacheDefinition"
	)

	return relationship?.partName ?? null
}

export interface OpenPivot {
	readonly table: Uint8Array
	readonly cache: string | null
	readonly cacheBytes: Uint8Array | null
	readonly definition: PivotDefinition
}

export async function openPivot(document: XlsxDocument, sheet: SheetId, part: string): Promise<OpenPivot | null> {
	if (!(await sheetTables(document, sheet)).some(candidate => partKey(candidate) === partKey(part))) return null

	const table = await partBytes(document.workbook, part)

	if (table === null) return null

	const cache = await cacheRelation(document.workbook, part)
	const cacheBytes = cache === null ? null : await partBytes(document.workbook, cache)

	return pivotOf(document, table, cache, cacheBytes)
}

function pivotOf(document: XlsxDocument, table: Uint8Array, cache: string | null, cacheBytes: Uint8Array | null): OpenPivot | null {
	try {
		return { table, cache, cacheBytes, definition: readPivotDefinition(table, cacheBytes, document.workbook.date1904) }
	} catch {
		return null
	}
}

// Reads kept per document and key while the bytes they read stay the same: slicers and timelines read their pivot
// tables after every edit, and a slicer filters each table sharing its cache. What they return is shared: callers
// must not change it.
const keptReads = new WeakMap<XlsxDocument, Map<string, { readonly from: readonly (Uint8Array | null)[]; readonly value: unknown }>>()

function sameFrom(a: readonly (Uint8Array | null)[], b: readonly (Uint8Array | null)[]): boolean {
	return (
		a.length === b.length &&
		a.every((bytes, k) => {
			const other = b[k] ?? null

			return bytes === null || other === null ? bytes === other : sameBytes(bytes, other)
		})
	)
}

export function keptRead<T>(document: XlsxDocument, key: string, from: readonly (Uint8Array | null)[], read: () => T): T {
	let reads = keptReads.get(document)

	if (reads === undefined) {
		reads = new Map()
		keptReads.set(document, reads)
	}

	const known = reads.get(key)

	if (known !== undefined && sameFrom(known.from, from)) return known.value as T

	const value = read()

	reads.set(key, { from, value })

	return value
}

// openPivot of a table part a sheet relates to (sheetTables lists it), kept while its and its cache's bytes stay the
// same.
export async function keptPivot(document: XlsxDocument, part: string): Promise<OpenPivot | null> {
	const table = await partBytes(document.workbook, part)

	if (table === null) return null

	const cache = await cacheRelation(document.workbook, part)
	const cacheBytes = cache === null ? null : await partBytes(document.workbook, cache)

	return keptRead(document, `pivot\n${partKey(part)}\n${String(document.workbook.date1904)}`, [table, cacheBytes], () =>
		pivotOf(document, table, cache, cacheBytes)
	)
}

// A cache's fields' shared item keys (cacheFieldKeys), kept while its bytes stay the same.
export function keptCacheKeys(document: XlsxDocument, cache: string, bytes: Uint8Array): string[][] {
	return keptRead(
		document,
		`keys\n${partKey(cache)}\n${String(document.date1904)}`,
		[bytes],
		() => cacheFieldKeys(bytes, document.date1904).keys
	)
}

// --- The source ---

export interface Source {
	readonly sheet: SheetId
	readonly sheetName: string
	readonly range: SheetRange
	// A table's name when the source names one.
	readonly name: string | null
	readonly table: PivotTable
}

function uniqueNames(names: readonly string[]): string[] {
	const taken = new Set<string>()

	return names.map(name => {
		let unique = name
		let n = 2

		while (taken.has(unique.toLowerCase())) unique = `${name}${String(n++)}`

		taken.add(unique.toLowerCase())

		return unique
	})
}

export async function readSource(
	document: XlsxDocument,
	sheet: SheetId,
	asked: SheetRange,
	name: string | null
): Promise<Source | SheetRefusal> {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return { reason: "pivotSource", detail: "sheet" }

	await document.ready(sheet)

	return sourceOf(document, sheet, asked, name)
}

// readSource of a sheet already parsed (documentCells reads parsed sheets only).
function sourceOf(document: XlsxDocument, sheet: SheetId, asked: SheetRange, name: string | null): Source | SheetRefusal {
	const entry = document.entry(sheet)

	if (entry === undefined || entry.kind !== "worksheet") return { reason: "pivotSource", detail: "sheet" }

	const cells = documentCells(document).sheet(entry.name)

	if (cells === null) return { reason: "pivotSource", detail: "sheet" }

	// Whole columns or rows stop where the sheet's cells do.
	const range: SheetRange = {
		startRow: asked.startRow,
		startCol: asked.startCol,
		endRow: Math.max(asked.startRow, Math.min(asked.endRow, cells.lastRow)),
		endCol: Math.max(asked.startCol, Math.min(asked.endCol, cells.lastCol))
	}
	const width = range.endCol - range.startCol + 1
	const records = range.endRow - range.startRow

	if (width * (records + 1) > MAX_SOURCE_CELLS || width > SHEET_MAX_COLS) return { reason: "tooLarge", detail: "pivot source" }

	const names: string[] = []

	for (let col = range.startCol; col <= range.endCol; col++) {
		const text = cells.cell(range.startRow, col).text.trim()

		if (text === "")
			return {
				reason: "pivotSource",
				detail: referenceText({
					kind: "cell",
					range: false,
					startRow: range.startRow,
					startCol: col,
					endRow: range.startRow,
					endCol: col,
					startRowAbs: false,
					startColAbs: false,
					endRowAbs: false,
					endColAbs: false
				})
			}

		names.push(text)
	}

	const table = pivotTable(uniqueNames(names), records, (record, field) =>
		cells.cell(range.startRow + 1 + record, range.startCol + field)
	)

	return { sheet, sheetName: entry.name, range, name, table }
}

// Where a cache's source is: a sheet's range, or a table (by name).
export async function resolveSource(
	document: XlsxDocument,
	ref: PivotSourceRef | null
): Promise<{ sheet: SheetId; range: SheetRange; name: string | null; part: string | null } | SheetRefusal> {
	if (ref === null) return { reason: "pivotUnsupported", detail: "source" }

	if (ref.name !== null) {
		for (const entry of document.worksheets()) {
			const found = (await document.sheetTables(entry.id)).find(table => table.name === ref.name?.toUpperCase())

			if (found !== undefined)
				return {
					sheet: entry.id,
					range: {
						startRow: found.range.startRow,
						startCol: found.range.startCol,
						endRow: found.range.endRow - found.totalsRows,
						endCol: found.range.endCol
					},
					name: ref.name,
					part: found.part
				}
		}

		return { reason: "pivotSource", detail: ref.name }
	}

	const entry = document.worksheets().find(candidate => ref.sheet !== null && sameSheet(candidate.name, ref.sheet))

	if (entry === undefined || ref.ref === null) return { reason: "pivotSource", detail: ref.sheet ?? "sheet" }

	return { sheet: entry.id, range: ref.ref, name: null, part: null }
}
