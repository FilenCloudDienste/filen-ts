import { describe, expect, it } from "vitest"
import { strFromU8, unzipSync } from "fflate"
import { bytesSource } from "../core/opc/index"
import { convertSheet } from "../core/ods/convert/index"
import { openOds } from "../core/ods/open"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { buildFixture, parts } from "./xlsxWriteFixtures"
import { cells, firstTile, IMMEDIATE, savedBytes, tileTexts } from "./sheetSessionFixtures"

// How an OpenDocument spreadsheet calculates: LibreOffice's AutoCalculate (settings.xml's "ooo:configuration-settings",
// Excel's manual calculation off) and precision as shown (table:calculation-settings, ODF 1.3 Part 3 §9.4.1), read
// and written back in place.

// A1 1.234, B1 = A1*1000.
const BODY = table(
	"One",
	'<table:table-row><table:table-cell office:value-type="float" office:value="1.234"><text:p>1.234</text:p></table:table-cell>' +
		'<table:table-cell table:formula="of:=[.A1]*1000" office:value-type="float" office:value="1234"><text:p>1234</text:p></table:table-cell></table:table-row>'
)
const MANUAL =
	'<config:config-item-set config:name="ooo:configuration-settings"><config:config-item config:name="AutoCalculate" config:type="boolean">false</config:config-item></config:config-item-set>'

async function open(bytes: Uint8Array) {
	const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	await result.session.intent()

	const sheet = result.info.sheets[0]?.id ?? 0

	return {
		session: result.session,
		info: result.info,
		sheet,
		shown: async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(result.session, sheet))

			return [tile.get("0,0"), tile.get("0,1")]
		}
	}
}

function settingsOf(bytes: Uint8Array): string {
	return strFromU8(unzipSync(bytes)["settings.xml"] ?? new Uint8Array(0))
}

async function calcOf(bytes: Uint8Array) {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	return opened.workbook.calc
}

describe("OpenDocument calculation settings", () => {
	it("reads AutoCalculate off as manual calculation", async () => {
		const { session, sheet, shown, info } = await open(odsBytes({ body: BODY, settings: MANUAL }))

		expect(info.state.extensions?.calculation?.mode).toBe("manual")

		await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "2"]]) })
		expect(await shown()).toEqual(["2", "1234"])

		await session.command({ type: "calc.now" })
		expect(await shown()).toEqual(["2", "2000"])
		session.close()
	})

	it("writes the calculation mode back to settings.xml, every other item as it was", async () => {
		const { session } = await open(odsBytes({ body: BODY }))

		expect((await session.command({ type: "calc.mode", mode: "manual" })).ok).toBe(true)

		const manual = await savedBytes(session)

		expect(settingsOf(manual)).toMatch(/config:name="AutoCalculate" config:type="boolean">false</)
		expect((await calcOf(manual)).mode).toBe("manual")

		await session.command({ type: "calc.mode", mode: "auto" })
		expect((await calcOf(await savedBytes(session))).mode).toBe("auto")
		session.close()

		const back = await open(manual)

		await back.session.command({ type: "calc.mode", mode: "auto" })

		const auto = await savedBytes(back.session)

		expect(settingsOf(auto)).toMatch(/config:name="AutoCalculate" config:type="boolean">true</)
		expect((await calcOf(auto)).mode).toBe("auto")
		back.session.close()
	})

	it("writes precision as shown to table:calculation-settings", async () => {
		const { session, shown } = await open(
			odsBytes({
				body: BODY.replace('office:value="1.234"', 'table:style-name="ce1" office:value="1.234"'),
				automatic:
					'<number:number-style style:name="N2"><number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1"/></number:number-style>' +
					'<style:style style:name="ce1" style:family="table-cell" style:parent-style-name="Default" style:data-style-name="N2"/>'
			})
		)

		expect((await session.command({ type: "calc.precision", displayed: true })).ok).toBe(true)
		expect(await shown()).toEqual(["1.23", "1230"])

		const displayed = await savedBytes(session)

		expect(odsContent(displayed)).toMatch(/<table:calculation-settings table:precision-as-shown="true"\/>/)
		expect((await calcOf(displayed)).fullPrecision).toBe(false)

		await session.undo()

		const full = await savedBytes(session)

		expect((await calcOf(full)).fullPrecision).toBe(true)
		session.close()

		// A source with the element keeps it, the attribute taken out.
		const back = await open(displayed)

		await back.session.command({ type: "calc.precision", displayed: false })

		const content = odsContent(await savedBytes(back.session))

		expect(content).toMatch(/<table:calculation-settings\/>/)
		back.session.close()
	})

	it("carries manual calculation and precision as shown across a conversion either way", async () => {
		const xlsx = buildFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }],
			workbookTail: '<calcPr calcMode="manual" fullPrecision="0"/>'
		})
		const ods = await convertSheet(xlsx, "xlsx", "ods")

		if (!ods.ok) throw new Error(ods.message)

		expect(await calcOf(ods.bytes)).toMatchObject({ mode: "manual", fullPrecision: false })

		const back = await convertSheet(ods.bytes, "ods", "xlsx")

		if (!back.ok) throw new Error(back.message)

		expect(parts(back.bytes)["xl/workbook.xml"] ?? "").toMatch(/<calcPr calcMode="manual" fullPrecision="0"\/>/)
	})
})
