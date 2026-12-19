import { unzipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import { ZipArchive, bytesSource } from "@filen/office/core/opc"
import { openOds } from "../core/ods/open"
import { openOdsSession } from "../core/ods/session"
import { openXlsxSession } from "../core/sheet/commands"
import type { SheetEvent, SheetOpenResult } from "../core/sheet/protocol"
import { openTextSession } from "../core/sheet/text"
import { openXlsx } from "../core/xlsx/read/index"
import { DEFAULT_WORKBOOK_CELLS, MAX_WORKBOOK_CELLS, MIN_WORKBOOK_CELLS, workbookCellBudget } from "../core/sheet/cellBudget"
import { DEFAULT_XLSX_LIMITS, MAX_SHEET_STRINGS, workbookReadLimits, workbookZipLimits } from "../core/xlsx/read/limits"
import { inThreadSheetHost } from "../dom/sheet/host"
import { platformCellBudget } from "../dom/sheet/budget"
import { xlsFile, xlsLabel, xlsNumber, xlsWorkbookStream } from "./encryption/xls"
import { odsBytes, table } from "./odsFixtures"
import { buildWorkbook, workbookFiles } from "./xlsxReadFixtures"
import { buildZip, text } from "./zipBuilder"
import { IMMEDIATE } from "./sheetSessionFixtures"

const MIB = 1024 * 1024

// Six cells: two rows of three.
const SIX = buildWorkbook({
	sheets: [
		{
			body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row><row r="2"><c r="A2"><v>4</v></c><c r="B2"><v>5</v></c><c r="C2"><v>6</v></c></row></sheetData>'
		}
	]
})

function kind(result: { readonly kind: string; readonly reason?: string }): string {
	return result.reason === undefined ? result.kind : `${result.kind}:${result.reason}`
}

// An xlsx session opens before its active sheet is read: the sheet then reports ready, or the failure.
async function sheetOutcome(events: readonly SheetEvent[]): Promise<string> {
	return vi.waitFor(() => {
		const found = events.find(event => event.type === "failed" || event.type === "sheetReady")

		if (found === undefined) throw new Error("the sheet has not been read yet")

		return found.type === "failed" ? `failed: ${found.message}` : found.type
	})
}

function close(result: SheetOpenResult | { readonly kind: string }): void {
	if (result.kind === "opened" && "session" in result) result.session.close()
}

describe("workbook cell budget", () => {
	it("follows device memory between the old cap and what a sheet's string table holds", () => {
		expect(workbookCellBudget(undefined)).toBe(DEFAULT_WORKBOOK_CELLS)
		expect(workbookCellBudget(Number.NaN)).toBe(DEFAULT_WORKBOOK_CELLS)
		expect(workbookCellBudget(0.5)).toBe(MIN_WORKBOOK_CELLS)
		expect(workbookCellBudget(2)).toBe(MIN_WORKBOOK_CELLS)
		expect(workbookCellBudget(4)).toBe(8_000_000)
		expect(workbookCellBudget(8)).toBe(MAX_WORKBOOK_CELLS)
		expect(workbookCellBudget(64)).toBe(MAX_WORKBOOK_CELLS)
		expect(MIN_WORKBOOK_CELLS).toBe(5_000_000)
		expect(MAX_WORKBOOK_CELLS).toBeLessThanOrEqual(MAX_SHEET_STRINGS)
	})

	it("opens a million rows of six columns by default", () => {
		expect(DEFAULT_XLSX_LIMITS.maxCells).toBeGreaterThanOrEqual(1_048_576 * 6)
		expect(DEFAULT_XLSX_LIMITS).toEqual(workbookReadLimits(DEFAULT_WORKBOOK_CELLS))
	})

	it("sizes the parts and the package from the cells, never below the fixed caps it replaced", () => {
		const small = workbookReadLimits(MIN_WORKBOOK_CELLS)
		const large = workbookReadLimits(MAX_WORKBOOK_CELLS)

		expect(small.maxSheetPart).toBe(512 * MIB)
		expect(small.maxSharedStringsPart).toBe(512 * MIB)
		expect(large.maxSheetPart).toBeGreaterThan(512 * MIB)
		expect(large.maxContentPart).toBeGreaterThan(large.maxSheetPart)
		expect(workbookReadLimits(Number.MAX_SAFE_INTEGER).maxCells).toBe(MAX_WORKBOOK_CELLS)

		for (const limits of [small, large]) {
			const xlsx = workbookZipLimits(limits, "xlsx")
			const ods = workbookZipLimits(limits, "ods")

			// Each format's entry cap follows only the parts that hold its cells.
			expect(xlsx.maxEntryUncompressed).toBe(Math.max(limits.maxSheetPart, limits.maxSharedStringsPart))
			expect(xlsx.maxTotalUncompressed).toBeGreaterThan(limits.maxSheetPart + limits.maxSharedStringsPart)
			expect(ods.maxEntryUncompressed).toBe(limits.maxContentPart)
			expect(ods.maxTotalUncompressed).toBeGreaterThan(limits.maxContentPart)
			expect(Number.isSafeInteger(xlsx.maxTotalUncompressed)).toBe(true)
			expect(Number.isSafeInteger(ods.maxTotalUncompressed)).toBe(true)
		}
	})

	// Only the central directory is read at open: the declared sizes are what the caps are held to.
	function declaring(sizes: Readonly<Record<string, number>>): Uint8Array {
		const files = {
			...workbookFiles({ sheets: [{ body: "<sheetData/>" }, { body: "<sheetData/>" }] }),
			"xl/drawings/drawing1.xml": text("<xdr:wsDr/>")
		}

		return buildZip(
			Object.entries(files).map(([name, data]) => ({
				name,
				data,
				...(sizes[name] !== undefined && { uncompressedSize: sizes[name] })
			}))
		)
	}

	it("lets a package past 512 MiB inflated through when its parts are within the budget", async () => {
		const bytes = declaring({ "xl/worksheets/sheet1.xml": 400 * MIB, "xl/worksheets/sheet2.xml": 400 * MIB })

		expect((await openXlsx(bytesSource(bytes))).ok).toBe(true)
		// The plain zip reader keeps its own caps for every other package.
		await expect(ZipArchive.open(bytesSource(bytes))).rejects.toMatchObject({ code: "tooLarge" })
	})

	it("lets a sheet part past 512 MiB through when the budget covers its cells", async () => {
		const bytes = declaring({ "xl/worksheets/sheet1.xml": 700 * MIB })
		const large = await openXlsx(bytesSource(bytes), { readLimits: workbookReadLimits(MAX_WORKBOOK_CELLS) })

		expect(large.ok).toBe(true)

		// Refused on its declared size, before a byte of it is inflated.
		expect(await openXlsx(bytesSource(bytes), { readLimits: workbookReadLimits(MIN_WORKBOOK_CELLS) })).toMatchObject({
			ok: false,
			reason: "tooLarge"
		})
	})
})

describe("parts read whole", () => {
	const budgets = [DEFAULT_XLSX_LIMITS, workbookReadLimits(MAX_WORKBOOK_CELLS)]

	function declaringXlsx(sizes: Readonly<Record<string, number>>): Uint8Array {
		const files = {
			...workbookFiles({ sheets: [{ body: "<sheetData/>" }] }),
			"xl/drawings/drawing1.xml": text("<xdr:wsDr/>")
		}

		return buildZip(
			Object.entries(files).map(([name, data]) => ({
				name,
				data,
				...(sizes[name] !== undefined && { uncompressedSize: sizes[name] })
			}))
		)
	}

	function declaringOds(sizes: Readonly<Record<string, number>>): Uint8Array {
		const files = unzipSync(odsBytes({ body: table("One", "") }))

		return buildZip(
			Object.entries(files).map(([name, data]) =>
				name === "mimetype"
					? { name, data, method: 0 as const }
					: { name, data, ...(sizes[name] !== undefined && { uncompressedSize: sizes[name] }) }
			)
		)
	}

	it("refuses an xlsx part other than a sheet or the shared strings past 512 MiB, under every budget", async () => {
		for (const part of ["xl/drawings/drawing1.xml", "xl/_rels/workbook.xml.rels", "[Content_Types].xml"]) {
			const bytes = declaringXlsx({ [part]: 600 * MIB })

			for (const readLimits of budgets) {
				expect(await openXlsx(bytesSource(bytes), { readLimits })).toMatchObject({ ok: false, reason: "tooLarge" })
			}
		}
	})

	it("lets an xlsx sheet past 512 MiB through when the budget covers it", async () => {
		const bytes = declaringXlsx({ "xl/worksheets/sheet1.xml": 600 * MIB })

		expect((await openXlsx(bytesSource(bytes), { readLimits: workbookReadLimits(MAX_WORKBOOK_CELLS) })).ok).toBe(true)
	})

	it("refuses an ods stream other than content.xml past 512 MiB, under every budget", async () => {
		for (const part of ["styles.xml", "META-INF/manifest.xml"]) {
			const bytes = declaringOds({ [part]: 600 * MIB })

			for (const readLimits of budgets) {
				expect(await openOds(bytesSource(bytes), { readLimits })).toMatchObject({
					ok: false,
					reason: "tooLarge",
					message: `${part} is too large`
				})
			}
		}
	})

	it("lets an ods content.xml past 512 MiB past the package gate", async () => {
		const result = await openOds(bytesSource(declaringOds({ "content.xml": 600 * MIB })))

		expect(result.ok ? "opened" : result.message).not.toMatch(/too large|size limit/)
	})
})

describe("a session's cell budget", () => {
	it("holds an xlsx to the budget it is opened with", async () => {
		const refusedEvents: SheetEvent[] = []
		const refused = await openXlsxSession(bytesSource(SIX), { kind: "xlsx", slicing: IMMEDIATE, maxCells: 5 }, event => {
			refusedEvents.push(event)
		})

		expect(await sheetOutcome(refusedEvents)).toBe("failed: The workbook holds more cells than the limit (xl/worksheets/sheet1.xml)")
		close(refused)

		const fitsEvents: SheetEvent[] = []
		const fits = await openXlsxSession(bytesSource(SIX), { kind: "xlsx", slicing: IMMEDIATE, maxCells: 6 }, event => {
			fitsEvents.push(event)
		})

		expect(await sheetOutcome(fitsEvents)).toBe("sheetReady")
		close(fits)
	})

	it("holds an ods to the budget it is opened with", async () => {
		const row =
			'<table:table-row><table:table-cell office:value-type="float" office:value="1"/><table:table-cell office:value-type="float" office:value="2"/><table:table-cell office:value-type="float" office:value="3"/></table:table-row>'
		const bytes = odsBytes({ body: table("One", row + row) })
		const refused = await openOdsSession(bytesSource(bytes), { kind: "ods", slicing: IMMEDIATE, maxCells: 5 }, () => undefined)

		expect(kind(refused)).toBe("failed:tooLarge")

		const fits = await openOdsSession(bytesSource(bytes), { kind: "ods", slicing: IMMEDIATE, maxCells: 6 }, () => undefined)

		expect(fits.kind).toBe("opened")
		close(fits)
	})

	it("holds a text file to the budget it is opened with", async () => {
		const bytes = new TextEncoder().encode("1,2,3\n4,5,6\n")
		const refused = await openTextSession(bytes, { kind: "csv", maxCells: 5 }, () => undefined)

		expect(kind(refused)).toBe("failed:tooLarge")

		const fits = await openTextSession(bytes, { kind: "csv", maxCells: 6 }, () => undefined)

		expect(fits.kind).toBe("opened")
		close(fits)
	})

	it("is the host's, else the platform's, for workbooks, text files and legacy conversions", async () => {
		expect(platformCellBudget()).toBe(workbookCellBudget(undefined))

		const small = inThreadSheetHost({ maxCells: 5 })
		const events: SheetEvent[] = []

		const workbook = await small.open(SIX.slice(), { kind: "xlsx", slicing: IMMEDIATE }, event => events.push(event))

		expect(await sheetOutcome(events)).toMatch(/^failed: /)
		close(workbook)
		expect(kind(await small.open(new TextEncoder().encode("1,2,3\n4,5,6\n"), { kind: "csv" }, () => undefined))).toBe("failed:tooLarge")
		small.dispose()

		const budgets: number[] = []
		const legacy = async (_file: Uint8Array, maxCells: number): Promise<Uint8Array> => {
			budgets.push(maxCells)

			return SIX
		}
		const xls = await xlsFile(xlsWorkbookStream([{ name: "Sheet1", records: [xlsLabel(0, 0, "Item"), xlsNumber(1, 0, 1)] }]))

		for (const host of [inThreadSheetHost({ legacy, maxCells: 1234 }), inThreadSheetHost({ legacy })]) {
			close(await host.open(xls.slice(), { kind: "xls", slicing: IMMEDIATE }, () => undefined))
			host.dispose()
		}

		expect(budgets).toEqual([1234, platformCellBudget()])
	})
})
