import { describe, expect, it } from "vitest"
import { StyleRunsBuilder } from "../core/ods/read/runs"
import { axisEntryAt } from "../core/sheet/axisRuns"
import { AxisFlag, type SheetAxisLayout, type SheetLayout } from "../core/sheet/protocol"
import type { SheetSession } from "../core/sheet/session"
import type { XlsxDocument } from "../core/xlsx/edit/document"
import { holdsLockedCell } from "../core/xlsx/edit/lockedCells"
import { legacySheetPassword, sheetPasswordCheck } from "../core/xlsx/edit/protection"
import { hashProtectionPassword, verifyProtectionPassword } from "../dom/protection"
import { cells, firstTile, openFixture, savedBytes, changeOf } from "./sheetSessionFixtures"
import { parts } from "./xlsxWriteFixtures"
import { budget } from "./timing"

// Sheet and workbook protection: honoured before any edit runs, set and taken off, and the passwords that guard
// them ([MS-OFFCRYPTO] §2.3.7.1 legacy verifier, §2.4.2.4 modern hash).

describe("protection passwords", () => {
	it("computes Excel's legacy 16-bit verifier", () => {
		// Known answers: Apache POI's CryptoFunctions.createXorVerifier1 and openpyxl's hash_password.
		expect(legacySheetPassword("password")).toBe("83AF")
		expect(legacySheetPassword("secret")).toBe("DAA7")
		expect(legacySheetPassword("")).toBe("")
	})

	it("checks a legacy hash at once and hands a modern one to the platform", () => {
		expect(sheetPasswordCheck({ legacy: "83AF" }, "password")).toEqual({ kind: "legacy", correct: true })
		expect(sheetPasswordCheck({ legacy: "83AF" }, "Password")).toEqual({ kind: "legacy", correct: false })
		expect(sheetPasswordCheck(null, "x")).toEqual({ kind: "none" })
		expect(
			sheetPasswordCheck({ algorithmName: "SHA-512", hashValue: "h", saltValue: "s", spinCount: 100000, legacy: "83AF" }, "x")
		).toEqual({
			kind: "modern",
			algorithm: "SHA-512",
			hash: "h",
			salt: "s",
			spinCount: 100000
		})
	})

	it("makes a modern hash the platform verifies", { timeout: 60_000 }, async () => {
		const hash = await hashProtectionPassword("Filen")

		expect(hash).toMatchObject({ algorithmName: "SHA-512", spinCount: 100_000 })

		const check = sheetPasswordCheck(hash, "Filen")

		if (check.kind !== "modern") throw new Error(check.kind)

		const input = {
			algorithm: "SHA-512" as const,
			hash: check.hash,
			salt: check.salt,
			spinCount: check.spinCount,
			input: "plain" as const
		}

		expect(await verifyProtectionPassword(input, "Filen")).toBe("correct")
		expect(await verifyProtectionPassword(input, "filen")).toBe("wrong")
	})

	it("refuses to spin a file's hash past the 10,000,000 spins Office supports, at once", async () => {
		const hash = {
			algorithm: "SHA-512" as const,
			hash: "A".repeat(86) + "==",
			salt: "AAAAAAAAAAAAAAAAAAAAAA==",
			input: "plain" as const
		}
		const started = performance.now()

		expect(await verifyProtectionPassword({ ...hash, spinCount: 4_000_000_000 }, "x")).toBe("unsupported")
		expect(await verifyProtectionPassword({ ...hash, spinCount: 10_000_001 }, "x")).toBe("unsupported")
		expect(await verifyProtectionPassword({ ...hash, spinCount: 1.5 }, "x")).toBe("unsupported")
		expect(await verifyProtectionPassword({ ...hash, spinCount: Number.NaN }, "x")).toBe("unsupported")
		expect(await verifyProtectionPassword({ ...hash, spinCount: -1 }, "x")).toBe("unsupported")
		expect(performance.now() - started).toBeLessThan(budget(1000))
	})

	it("stops a check when its signal aborts", async () => {
		const controller = new AbortController()
		const check = verifyProtectionPassword(
			{ algorithm: "SHA-512", hash: "A".repeat(86) + "==", salt: "AAAAAAAAAAAAAAAAAAAAAA==", spinCount: 10_000_000, input: "plain" },
			"x",
			{ signal: controller.signal }
		)

		setTimeout(() => {
			controller.abort()
		}, 20)

		await expect(check).rejects.toMatchObject({ code: "aborted" })
	})
})

describe("sheet session: sheet protection", () => {
	it("protects a sheet, then refuses locked cells and actions it does not allow; unprotected, both run", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }]
		})
		const sheet = info.sheets[0]!.id
		const protectedChange = changeOf(
			await session.command({
				type: "sheet.protect",
				sheet,
				allows: ["selectLockedCells", "selectUnlockedCells", "insertRows"],
				hash: { legacy: "83AF" }
			})
		)

		expect(protectedChange.layouts[0]?.layout.protection?.hasPassword).toBe(true)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain(
			// Objects and scenarios are protected unless allowed, as Excel writes them.
			'<sheetProtection password="83AF" sheet="1" objects="1" scenarios="1" insertRows="0"/>'
		)

		const edit = await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "2"]]) })
		const deleteRows = await session.command({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 1 })
		const insertRows = await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })

		expect(edit.ok ? null : edit.refusal.reason).toBe("protectedSheet")
		expect(deleteRows.ok ? null : deleteRows.refusal).toEqual({ reason: "protectedSheet", detail: "deleteRows" })
		expect(insertRows.ok).toBe(true)

		const again = await session.command({ type: "sheet.protect", sheet, allows: [] })

		expect(again.ok ? null : again.refusal.reason).toBe("protectedSheet")
		expect(await session.query("protection.hash", { target: { sheet } })).toEqual({ legacy: "83AF" })

		changeOf(await session.command({ type: "sheet.unprotect", sheet }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "2"]]) }))

		for (let k = 0; k < 4; k++) changeOf(await session.undo())

		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})
})

describe("sheet session: rows and columns deleted on a protected sheet that allows it", () => {
	// Formats 1 and 2 are the locked and the unlocked one.
	const LOCKS =
		'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
		'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
		'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
		'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
		'<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
		'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection locked="0"/></xf></cellXfs>' +
		'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
	const PROTECTED = '<sheetProtection sheet="1" deleteRows="0" deleteColumns="0"/>'

	for (const { name, body, axis, refused } of [
		{
			name: "a row whose cells are locked",
			axis: "rows",
			refused: true,
			body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'
		},
		{
			name: "a column whose cells are locked",
			axis: "cols",
			refused: true,
			body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'
		},
		{
			name: "a row whose cells but the blank ones are unlocked",
			axis: "rows",
			refused: true,
			body: '<sheetData><row r="1"><c r="A1" s="2"><v>1</v></c></row></sheetData>'
		},
		{
			name: "a column whose cells but the blank ones are unlocked",
			axis: "cols",
			refused: true,
			body: '<sheetData><row r="1"><c r="A1" s="2"><v>1</v></c></row></sheetData>'
		},
		{
			name: "a row formatted unlocked as a whole",
			axis: "rows",
			refused: false,
			body: '<sheetData><row r="1" s="2" customFormat="1"><c r="A1" s="2"><v>1</v></c></row></sheetData>'
		},
		{
			name: "a row formatted unlocked as a whole but for one cell",
			axis: "rows",
			refused: true,
			body: '<sheetData><row r="1" s="2" customFormat="1"><c r="C1"><v>1</v></c></row></sheetData>'
		},
		{
			name: "a row of unlocked columns",
			axis: "rows",
			refused: false,
			body: '<cols><col min="1" max="16384" width="9" style="2"/></cols><sheetData><row r="1"><c r="A1" s="2"><v>1</v></c></row></sheetData>'
		},
		{
			name: "an unlocked column",
			axis: "cols",
			refused: false,
			body: '<cols><col min="1" max="1" width="9" style="2"/></cols><sheetData><row r="1"><c r="A1" s="2"><v>1</v></c><c r="B1"><v>1</v></c></row></sheetData>'
		},
		{
			name: "an unlocked column a locked row crosses",
			axis: "cols",
			refused: true,
			body: '<cols><col min="1" max="1" width="9" style="2"/></cols><sheetData><row r="9" s="1" customFormat="1"/></sheetData>'
		}
	] as const)
		it(`${refused ? "refuses" : "deletes"} ${name}`, async () => {
			const { session, info, bytes } = await openFixture({ sheets: [{ name: "One", body: `${body}${PROTECTED}` }], styles: LOCKS })
			const sheet = info.sheets[0]!.id
			const result = await session.command({ type: "axis.delete", sheet, axis, at: 0, count: 1 })

			expect(result.ok ? null : result.refusal).toEqual(
				refused ? { reason: "protectedSheet", detail: axis === "rows" ? "deleteRows" : "deleteColumns" } : null
			)

			if (result.ok) changeOf(await session.undo())

			expect(await savedBytes(session)).toEqual(bytes)
			session.close()
		})

	it("finds the locked cells a look at every cell finds, blank ones in format runs too", async () => {
		let seed = 7
		const random = (below: number): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0

			return (seed >>> 8) % below
		}
		const col = (index: number): string => String.fromCharCode(65 + index)
		let found = 0

		for (let round = 0; round < 60; round++) {
			// Mostly unlocked, so that a locked cell is one among many.
			const style = (): number => (random(12) === 0 ? random(2) : 2)
			const rows = Array.from({ length: 6 }, (_, r) => {
				if (random(3) === 0) return ""

				const own = random(2) === 0 ? ` s="${String(style())}" customFormat="1"` : ""
				const held = Array.from({ length: 5 }, (_, c) =>
					random(2) === 0 ? `<c r="${col(c)}${String(r + 1)}" s="${String(style())}"/>` : ""
				)

				return `<row r="${String(r + 1)}"${own}>${held.join("")}</row>`
			})
			const split = 1 + random(4)
			const cols =
				`<cols><col min="1" max="${String(split)}" width="9" style="${String(style())}"/>` +
				`${random(4) === 0 ? "" : `<col min="${String(split + 1)}" max="5" width="9" style="${String(style())}"/>`}</cols>`
			const { session, info } = await openFixture({
				sheets: [{ name: "One", body: `${cols}<sheetData>${rows.join("")}</sheetData>${PROTECTED}` }],
				styles: LOCKS
			})
			const sheet = info.sheets[0]!.id
			const document = (session as unknown as SheetSession<XlsxDocument>).document
			const runs = new StyleRunsBuilder()

			await firstTile(session, sheet)

			for (let row = 0; row < 6; row += 2) {
				const start = random(5)

				if (random(2) === 0) runs.add(start, start + 1 + random(5 - start), style())

				runs.endRows(row, row + 2)
			}

			const model = document.model(sheet)!

			if (random(2) === 0) model.styleRuns = runs.finish()!

			for (let k = 0; k < 40; k++) {
				const startRow = random(6)
				const startCol = random(5)
				const range = { startRow, startCol, endRow: startRow + random(6 - startRow), endCol: startCol + random(5 - startCol) }
				let expected = false

				for (let r = range.startRow; r <= range.endRow; r++)
					for (let c = range.startCol; c <= range.endCol; c++) expected ||= document.locked(sheet, r, c)

				expect(holdsLockedCell(document, sheet, range), JSON.stringify({ round, range })).toBe(expected)

				if (expected) found++
			}

			session.close()
		}

		expect(found).toBeGreaterThan(200)
		expect(found).toBeLessThan(2200)
	})
})

describe("sheet session: the lock of rows, columns and the default format in the layout", () => {
	const flagsAt = (axis: SheetAxisLayout | undefined, index: number): number =>
		axis === undefined ? 0 : (axis.flags[axisEntryAt(axis, index)] ?? 0)
	const styles = (unlockedDefault: boolean): string => {
		const unlocked = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection locked="0"/></xf>'
		const locked = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'

		return (
			'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
			'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
			'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
			'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
			`<cellXfs count="3">${unlockedDefault ? unlocked : locked}${locked.replace('numFmtId="0"', 'numFmtId="14"')}${unlocked}</cellXfs>`
		)
	}
	// Column B and row 3 unlocked, row 5 locked.
	const BODY =
		'<cols><col min="2" max="2" style="2"/></cols>' +
		'<sheetData><row r="3" s="2" customFormat="1"/><row r="5" s="1" customFormat="1"/></sheetData>'

	it("marks unlocked rows and columns while the sheet is protected only", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: BODY }], styles: styles(false) })
		const sheet = info.sheets[0]!.id
		const marks = (layout: Partial<SheetLayout>): boolean[] =>
			[flagsAt(layout.cols, 1), flagsAt(layout.rows, 2), flagsAt(layout.rows, 4)].map(flags => (flags & AxisFlag.UNLOCKED) !== 0)

		expect(marks(info.activeLayout)).toEqual([false, false, false])

		const protectedChange = changeOf(
			await session.command({ type: "sheet.protect", sheet, allows: ["selectUnlockedCells", "formatCells"] })
		)
		const layout = protectedChange.layouts[0]!.layout

		expect(marks(layout)).toEqual([true, true, false])
		expect(flagsAt(layout.rows, 4) & AxisFlag.STYLED).not.toBe(0)
		expect(layout.protection).not.toHaveProperty("defaultUnlocked")

		const unprotected = changeOf(await session.command({ type: "sheet.unprotect", sheet }))

		expect(marks(unprotected.layouts[0]!.layout)).toEqual([false, false, false])
		session.close()
	})

	it("says when the default format is unlocked", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: `${BODY}<sheetProtection sheet="1"/>` }],
			styles: styles(true)
		})

		expect(info.activeLayout.protection?.defaultUnlocked).toBe(true)
		session.close()
	})
})

describe("sheet session: workbook protection", () => {
	it("locks the structure, refusing sheet edits, and keeps a revisions lock when taken off", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{ name: "One", body: "<sheetData/>" },
				{ name: "Two", body: "<sheetData/>" }
			]
		})
		const one = info.sheets[0]!.id

		changeOf(await session.command({ type: "workbook.protect", structure: true, windows: false }))
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toContain('<workbookProtection lockStructure="1"/>')

		const renamed = await session.command({ type: "sheet.rename", sheet: one, name: "Main" })
		const added = await session.command({ type: "sheet.add" })

		expect(renamed.ok ? null : renamed.refusal.reason).toBe("protectedWorkbook")
		expect(added.ok ? null : added.refusal.reason).toBe("protectedWorkbook")

		changeOf(await session.command({ type: "workbook.unprotect" }))
		changeOf(await session.command({ type: "sheet.rename", sheet: one, name: "Main" }))
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).not.toContain("workbookProtection")
		session.close()

		const revisions = await openFixture({
			sheets: [{ name: "One", body: "<sheetData/>" }],
			workbookTail: '<workbookProtection lockStructure="1" lockRevision="1"/>'
		})

		changeOf(await revisions.session.command({ type: "workbook.unprotect" }))
		expect(parts(await savedBytes(revisions.session))["xl/workbook.xml"]).toContain('<workbookProtection lockRevision="1"/>')
		revisions.session.close()
	})
})

describe("sheet session: protection of a sheet still being parsed", () => {
	it("is in the layout an open answers, as the preview's tiles flag locked cells", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><sheetProtection sheet="1" selectLockedCells="1"/>'
				}
			]
		})

		expect(info.activeLayout.protection?.allows.has("selectLockedCells")).toBe(false)
		expect(info.activeLayout.protection?.allows.has("selectUnlockedCells")).toBe(true)
		session.close()
	})
})

describe("sheet session: protection undone", () => {
	it("keeps the source's unprotected sheetProtection element through protect and undo", async () => {
		// Excel keeps the Protect Sheet choices in an element without sheet="1" once a sheet is unprotected.
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><sheetProtection formatCells="0" selectLockedCells="1"/>'
				}
			]
		})
		const one = info.sheets[0]!.id

		changeOf(await session.command({ type: "sheet.protect", sheet: one, allows: ["selectUnlockedCells"] }))
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('sheet="1"')
		changeOf(await session.undo())

		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})

	it("drops a protecting element when the sheet is unprotected", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetData/><sheetProtection sheet="1" formatCells="0"/>' }]
		})

		changeOf(await session.command({ type: "sheet.unprotect", sheet: info.sheets[0]!.id }))
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).not.toContain("sheetProtection")
		session.close()
	})
})
