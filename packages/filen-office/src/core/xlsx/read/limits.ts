import type { ZipLimits } from "../../opc/zipReader"
import { DEFAULT_WORKBOOK_CELLS, MAX_WORKBOOK_CELLS } from "../../sheet/cellBudget"
import { XlsxReadError } from "./errors"

// Caps on what one workbook may hold, checked as it is read, so a hostile file costs bounded memory and time.
// A platform with less memory passes lower ones (workbookReadLimits).
export interface XlsxLimits {
	readonly maxSheets: number
	// Cells (stored slots) across every parsed sheet.
	readonly maxCells: number
	readonly maxSharedStrings: number
	// Inflated bytes of one worksheet part, which is inflated whole before it is parsed.
	readonly maxSheetPart: number
	// Inflated bytes of an OpenDocument content.xml: every sheet in one part, read as a stream.
	readonly maxContentPart: number
	// Inflated bytes of workbook.xml, styles.xml and the theme.
	readonly maxMetaPart: number
	readonly maxSharedStringsPart: number
	// Elements of workbook.xml or styles.xml, counted before either is parsed into a tree.
	readonly maxMetaElements: number
	// Children of the root (sections) across workbook.xml and every parsed sheet: each is kept as its own copy.
	readonly maxSections: number
	// Merged ranges across every parsed sheet.
	readonly maxMerges: number
	readonly maxDefinedNames: number
	// Records of one kind in styles.xml (fonts, fills, borders, xfs, dxfs, numFmts).
	readonly maxStyleRecords: number
	// Column ranges across every parsed sheet (one sheet holds at most one per column).
	readonly maxColRanges: number
	// Hyperlinks of one sheet.
	readonly maxSheetLinks: number
	// Elements of one sheet's data validations, and of its conditional formats: rules and what they hold.
	readonly maxSheetRuleElements: number
}

// Hyperlinks a sheet may hold and still open: above Excel's 65,530, which a generator may pass and links cut into
// pieces do. No edit leaves a sheet with more.
export const MAX_READ_LINKS = 262_144

// Distinct strings one sheet's own table holds: a JS Map refuses past 2^24 entries, so the reader refuses first.
// A sheet's own strings are at most one per cell, so the largest cell budget is this cap.
export const MAX_SHEET_STRINGS = MAX_WORKBOOK_CELLS

const MIB = 1024 * 1024
// Inflated bytes allowed per cell: a sheet part's cell with its reference, style and value is 40 to 60 bytes.
const SHEET_PART_BYTES_PER_CELL = 64
// An OpenDocument cell spells its type, value and paragraph out (100 bytes and more); content.xml is streamed.
const CONTENT_PART_BYTES_PER_CELL = 256
// What a package holds besides the sheets and the strings: styles, drawings, media, pivot caches.
const PACKAGE_OVERHEAD = 512 * MIB
const MIN_PART = 512 * MIB
// Inflated bytes of any other part: those are read whole with no cap of their own, so the per-entry cap the
// sheet budget raises must not raise theirs.
export const MAX_WHOLE_PART = 512 * MIB

// The read caps for a budget of `maxCells`, the part sizes following it so a sheet within the budget is never
// refused for its bytes.
export function workbookReadLimits(maxCells: number): XlsxLimits {
	const cells = Math.min(MAX_WORKBOOK_CELLS, Math.max(0, Math.floor(maxCells)))
	const part = Math.max(MIN_PART, cells * SHEET_PART_BYTES_PER_CELL)

	return {
		maxSheets: 4096,
		maxCells: cells,
		maxSharedStrings: 16_000_000,
		maxSheetPart: part,
		maxContentPart: Math.max(MIN_PART, cells * CONTENT_PART_BYTES_PER_CELL),
		maxMetaPart: 64 * MIB,
		maxSharedStringsPart: part,
		maxMetaElements: 2_000_000,
		maxSections: 131_072,
		maxMerges: 1_000_000,
		maxDefinedNames: 1_000_000,
		maxStyleRecords: 1_000_000,
		maxColRanges: 262_144,
		maxSheetLinks: MAX_READ_LINKS,
		maxSheetRuleElements: 1_000_000
	}
}

// The package caps that let every part within `limits` through: the zip refuses on declared sizes, before reading.
// An xlsx holds its cells in the sheet and shared strings parts, an OpenDocument spreadsheet in content.xml.
export function workbookZipLimits(limits: XlsxLimits, format: "xlsx" | "ods"): Partial<ZipLimits> {
	if (format === "ods")
		return { maxEntryUncompressed: limits.maxContentPart, maxTotalUncompressed: limits.maxContentPart + PACKAGE_OVERHEAD }

	return {
		maxEntryUncompressed: Math.max(limits.maxSheetPart, limits.maxSharedStringsPart),
		maxTotalUncompressed: limits.maxSheetPart + limits.maxSharedStringsPart + PACKAGE_OVERHEAD
	}
}

// The first entry past MAX_WHOLE_PART that `large` does not name: what the per-entry cap let through for the
// cell-holding parts only.
export function oversizedEntry<T extends { readonly name: string; readonly uncompressedSize: number }>(
	entries: Iterable<T>,
	large: (name: string) => boolean
): T | undefined {
	for (const entry of entries) if (entry.uncompressedSize > MAX_WHOLE_PART && !large(entry.name)) return entry

	return undefined
}

export const DEFAULT_XLSX_LIMITS: XlsxLimits = workbookReadLimits(DEFAULT_WORKBOOK_CELLS)

type BudgetKind = "cells" | "sections" | "merges" | "colRanges"

const BUDGET_MESSAGES: Readonly<Record<BudgetKind, string>> = {
	cells: "The workbook holds more cells than the limit",
	sections: "The workbook holds more sections than the limit",
	merges: "Too many merged ranges",
	colRanges: "Too many column ranges"
}

// What every parsed sheet of one workbook may still take, shared by sheets parsed at the same time.
export class XlsxReadBudget {
	private readonly left: Record<BudgetKind, number>

	constructor(limits: XlsxLimits, workbookSections: number) {
		this.left = {
			cells: limits.maxCells,
			sections: limits.maxSections - workbookSections,
			merges: limits.maxMerges,
			colRanges: limits.maxColRanges
		}
	}

	remaining(kind: BudgetKind): number {
		return this.left[kind]
	}

	// One sheet's reading: what it takes is given back when the reading fails.
	lease(part: string): XlsxReadLease {
		return new XlsxReadLease(this.left, part)
	}
}

export class XlsxReadLease {
	private readonly left: Record<BudgetKind, number>
	private readonly part: string
	private readonly taken: Record<BudgetKind, number> = { cells: 0, sections: 0, merges: 0, colRanges: 0 }

	constructor(left: Record<BudgetKind, number>, part: string) {
		this.left = left
		this.part = part
	}

	take(kind: BudgetKind, count: number): void {
		if (count > this.left[kind]) throw new XlsxReadError("tooLarge", BUDGET_MESSAGES[kind], this.part)

		this.left[kind] -= count
		this.taken[kind] += count
	}

	release(): void {
		for (const kind of Object.keys(this.taken) as BudgetKind[]) {
			this.left[kind] += this.taken[kind]
			this.taken[kind] = 0
		}
	}
}
