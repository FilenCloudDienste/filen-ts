import { EXCEL_BUILTIN_FORMATS } from "../../sheet/numfmt/builtins"
import { XF_APPLY_PARTS } from "../../sheet/style/xfApply"
import { XlsxReadError } from "../read/errors"
import type { XlsxBorder, XlsxCellStyle, XlsxDxf, XlsxFill, XlsxFont, XlsxStyleTable, XlsxTableStyle, XlsxXf } from "./types"

// The built-in number formats every file implies (ECMA-376 Part 1 §18.8.30), as Excel defines them (MS-OI29500
// §2.1.712 a: Excel shows id 14 as m/d/yyyy, so "mm-dd-yy" written as id 14 would show otherwise). Ids 5-8, 23-36,
// 41-44 and 50-81 depend on the language and are not listed.
export const BUILTIN_NUMBER_FORMATS: ReadonlyMap<number, string> = EXCEL_BUILTIN_FORMATS

const BUILTIN_IDS: ReadonlyMap<string, number> = new Map([...BUILTIN_NUMBER_FORMATS].map(([id, code]) => [code, id]))

// Custom number format ids start here (ECMA-376 Part 1 §18.8.30).
export const FIRST_CUSTOM_NUMBER_FORMAT = 164

// "Unique cell formats/cell styles" in Excel's specifications and limits.
export const MAX_CELL_XFS = 65_490

// Normal's record (cellStyleXfs) where the stylesheet has none: every part included.
export const IMPLIED_STYLE_XF: XlsxXf = { numFmtId: 0, fontId: 0, fillId: 0, borderId: 0, xfId: -1, flags: XF_APPLY_PARTS }

// A record's identity for reuse: keys sorted, so equal records written in any order compare alike.
export function recordKey(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined"
	if (Array.isArray(value)) return `[${value.map(recordKey).join(",")}]`

	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

	return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${recordKey(entry)}`).join(",")}}`
}

// A border's identity: an edge without a line (<left/>, style "none") is no edge.
function borderKey(border: XlsxBorder): string {
	const lines: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(border)) {
		if (typeof value === "object" && (value.style === undefined || (value.style as string) === "none")) continue

		lines[key] = value
	}

	return recordKey(lines)
}

function keyOf(kind: string, record: unknown): string {
	return kind + (kind === "border" ? borderKey(record as XlsxBorder) : recordKey(record))
}

export interface StyleSource {
	readonly numFmts: Map<number, string>
	// Ids of numFmt records without a code: not formats, but taken.
	readonly codelessNumFmts?: ReadonlySet<number>
	readonly fonts: XlsxFont[]
	readonly fills: XlsxFill[]
	readonly borders: XlsxBorder[]
	readonly cellStyleXfs: XlsxXf[]
	readonly cellXfs: XlsxXf[]
	readonly cellStyles: XlsxCellStyle[]
	readonly dxfs: XlsxDxf[]
	readonly tableStyles?: XlsxTableStyle[]
	readonly indexedColors: number[] | null
}

const NO_FILL: XlsxFill = { kind: "pattern", pattern: "none" }
const NO_INDEXES: ReadonlySet<number> = new Set()

// Records added at most to give a cell style's record the index the source names it by (an xfId is untrusted).
const MAX_STYLE_XF_GAP = 256

type ReferenceKey = "numFmtId" | "fontId" | "fillId" | "borderId" | "xfId"

type MissingRecords = Readonly<Record<ReferenceKey, Set<number>>>

const REFERENCES: readonly ReferenceKey[] = ["numFmtId", "fontId", "fillId", "borderId", "xfId"]

export class StyleTable implements XlsxStyleTable {
	readonly numFmts: Map<number, string>
	readonly fonts: XlsxFont[]
	readonly fills: XlsxFill[]
	readonly borders: XlsxBorder[]
	readonly cellStyleXfs: XlsxXf[]
	readonly cellXfs: XlsxXf[]
	// The named cell styles: the source's in their order (a redefined one points at another cellStyleXfs record),
	// then those added.
	cellStyles: readonly XlsxCellStyle[]
	readonly sourceCellStyles: readonly XlsxCellStyle[]
	readonly dxfs: XlsxDxf[]
	readonly tableStyles: readonly XlsxTableStyle[]
	readonly indexedColors: readonly number[] | null
	readonly sourceCounts: {
		readonly numFmts: number
		readonly fonts: number
		readonly fills: number
		readonly borders: number
		readonly cellStyleXfs: number
		readonly cellXfs: number
		readonly dxfs: number
	}
	// Records by key, so an equal append reuses one: appended ones, and the source's (first of equals), indexed on
	// a kind's first append so a change back to a format the file had finds it.
	private readonly appended = new Map<string, number>()
	private readonly indexed = new Set<string>()
	// Custom format ids by code (first wins), built on first use.
	private codes: Map<string, number> | null = null
	private readonly codelessNumFmts: ReadonlySet<number>
	private missingRecords: MissingRecords | null = null

	constructor(source: StyleSource) {
		this.numFmts = source.numFmts
		this.codelessNumFmts = source.codelessNumFmts ?? new Set()
		this.fonts = source.fonts
		this.fills = source.fills
		this.borders = source.borders
		this.cellStyleXfs = source.cellStyleXfs
		this.cellXfs = source.cellXfs
		this.cellStyles = source.cellStyles
		this.sourceCellStyles = [...source.cellStyles]
		this.dxfs = source.dxfs
		this.tableStyles = source.tableStyles ?? []
		this.indexedColors = source.indexedColors
		this.sourceCounts = {
			numFmts: source.numFmts.size,
			fonts: source.fonts.length,
			fills: source.fills.length,
			borders: source.borders.length,
			cellStyleXfs: source.cellStyleXfs.length,
			cellXfs: source.cellXfs.length,
			dxfs: source.dxfs.length
		}
	}

	// A record's number format code: custom first (a file may redefine a built-in id), then the built-in one.
	numberFormat(id: number): string | undefined {
		return this.numFmts.get(id) ?? BUILTIN_NUMBER_FORMATS.get(id)
	}

	numFmtId(code: string): number {
		if (this.codes === null) {
			this.codes = new Map()

			for (const [id, custom] of this.numFmts) if (!this.codes.has(custom)) this.codes.set(custom, id)
		}

		const custom = this.codes.get(code)

		if (custom !== undefined) return custom

		const builtin = BUILTIN_IDS.get(code)

		if (builtin !== undefined && !this.numFmts.has(builtin)) return builtin

		let id = FIRST_CUSTOM_NUMBER_FORMAT

		for (const existing of this.numFmts.keys()) if (existing >= id) id = existing + 1
		while (this.missing().numFmtId.has(id)) id++

		this.numFmts.set(id, code)
		this.codes.set(code, id)

		return id
	}

	// The indexes and custom number format ids the source's formats and named cell styles name without a record: no
	// appended record takes one, or the cells of those formats and styles would show it. Index 0 is never one
	// (seedImpliedStyles and a save add the default), nor is fill 1 where the source has no fills.
	private missing(): MissingRecords {
		if (this.missingRecords !== null) return this.missingRecords

		const counts = this.sourceCounts
		const first: Readonly<Record<ReferenceKey, number>> = {
			numFmtId: FIRST_CUSTOM_NUMBER_FORMAT,
			fontId: Math.max(1, counts.fonts),
			fillId: counts.fills === 0 ? 2 : counts.fills,
			borderId: Math.max(1, counts.borders),
			xfId: Math.max(1, counts.cellStyleXfs)
		}
		const missing = {
			numFmtId: new Set<number>(),
			fontId: new Set<number>(),
			fillId: new Set<number>(),
			borderId: new Set<number>(),
			xfId: new Set<number>()
		}

		for (const id of this.codelessNumFmts) if (id >= first.numFmtId && !this.numFmts.has(id)) missing.numFmtId.add(id)

		for (const xfs of [this.cellXfs.slice(0, counts.cellXfs), this.cellStyleXfs.slice(0, counts.cellStyleXfs)])
			for (const xf of xfs)
				for (const key of REFERENCES)
					if (xf[key] >= first[key] && !(key === "numFmtId" && this.numFmts.has(xf[key]))) missing[key].add(xf[key])

		for (const style of this.sourceCellStyles) if (style.xfId >= first.xfId) missing.xfId.add(style.xfId)

		this.missingRecords = missing

		return missing
	}

	// The format with the default for each record it names that the workbook lacks (a source's format may, and one made
	// from it would).
	resolvedXf(xf: XlsxXf): XlsxXf {
		const missing = this.missing()
		let next = xf

		for (const key of REFERENCES) if (missing[key].has(xf[key])) next = { ...next, [key]: 0 }

		return next
	}

	appendFont(font: XlsxFont): number {
		return this.append("font", this.fonts, font, this.missing().fontId, this.fonts[0] ?? {})
	}

	appendFill(fill: XlsxFill): number {
		return this.append("fill", this.fills, fill, this.missing().fillId, NO_FILL)
	}

	appendBorder(border: XlsxBorder): number {
		return this.append("border", this.borders, border, this.missing().borderId, {})
	}

	// `copy`: a record of its own even where the source holds an equal one (an appended equal one is still reused).
	appendXf(xf: XlsxXf, copy = false): number {
		const key = `xf${recordKey(xf)}`

		if (!copy) this.indexSource("xf", this.cellXfs, this.sourceCounts.cellXfs)

		const existing = copy ? this.copies.get(key) : this.appended.get(key)

		if (existing !== undefined) return existing
		if (this.cellXfs.length >= MAX_CELL_XFS)
			throw new XlsxReadError("styleLimit", "The workbook has as many cell formats as Excel allows")

		this.cellXfs.push(xf)

		const index = this.cellXfs.length - 1

		this.copies.set(key, index)
		if (!this.appended.has(key)) this.appended.set(key, index)

		return index
	}

	// A named cell style's record, undefined where the workbook lacks it (one only filling its index is none).
	styleXf(xfId: number): XlsxXf | undefined {
		return this.missing().xfId.has(xfId) ? undefined : this.cellStyleXfs[xfId]
	}

	// A cell style's record (cellStyleXfs), appended as given: a style redefined points at a new one. `named`: the index
	// the source names the record by, taken where it lacks one there. `lacking`: the record of a missing index passed
	// over, where one is known.
	appendStyleXf(xf: XlsxXf, named?: number, lacking?: (xfId: number) => XlsxXf | undefined): number {
		const missing = this.missing().xfId
		const length = this.cellStyleXfs.length
		let index = length

		if (named !== undefined && missing.has(named) && named - length <= MAX_STYLE_XF_GAP) index = named
		else while (missing.has(index)) index++

		if (Math.max(index, length) + this.cellXfs.length >= MAX_CELL_XFS)
			throw new XlsxReadError("styleLimit", "The workbook has as many cell formats as Excel allows")

		const put = (at: number, record: XlsxXf): void => {
			this.cellStyleXfs[at] = { ...this.resolvedXf(record), xfId: -1 }
			missing.delete(at)
		}

		for (let at = length; at < index; at++) {
			const record = missing.has(at) ? lacking?.(at) : undefined

			if (record === undefined) this.cellStyleXfs.push(IMPLIED_STYLE_XF)
			else put(at, record)
		}

		put(index, xf)

		return index
	}

	appendDxf(dxf: XlsxDxf): number {
		return this.append("dxf", this.dxfs, dxf, NO_INDEXES, {})
	}

	// Appended cell formats by key, for `copy` appends.
	private readonly copies = new Map<string, number>()

	private indexSource<T>(kind: string, list: readonly T[], count: number): void {
		if (this.indexed.has(kind)) return

		this.indexed.add(kind)

		for (let i = 0; i < count && i < list.length; i++) {
			const key = keyOf(kind, list[i])

			if (!this.appended.has(key)) this.appended.set(key, i)
		}
	}

	// `skipped`: the indexes the record may not take, filled with `filler`.
	private append<T>(kind: "font" | "fill" | "border" | "dxf", list: T[], record: T, skipped: ReadonlySet<number>, filler: T): number {
		this.indexSource(
			kind,
			list,
			this.sourceCounts[kind === "font" ? "fonts" : kind === "fill" ? "fills" : kind === "border" ? "borders" : "dxfs"]
		)

		const key = keyOf(kind, record)
		const existing = this.appended.get(key)

		if (existing !== undefined) return existing

		while (skipped.has(list.length)) list.push(filler)

		list.push(record)
		this.appended.set(key, list.length - 1)

		return list.length - 1
	}
}
