import { describe, expect, it } from "vitest"
import { strFromU8, unzipSync } from "fflate"
import { convertSheet } from "../core/ods/convert/index"
import { paperPoints, paperSizeKnown } from "../core/sheet/print/paper"
import { buildWorkbook } from "./xlsxReadFixtures"

// The paper pageSetup's paperSize numbers name, as Excel reads them, and the page an OpenDocument copy gets from them.

function millimetres(size: number): readonly [number, number] {
	const { width, height } = paperPoints(size)

	return [Math.round((width / 72) * 25.4), Math.round((height / 72) * 25.4)]
}

async function odsPage(pageSetup: string): Promise<{ readonly lossy: readonly string[]; readonly page: string }> {
	const result = await convertSheet(
		buildWorkbook({
			sheets: [{ name: "Page", body: `<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><pageSetup ${pageSetup}/>` }]
		}),
		"xlsx",
		"ods"
	)

	if (!result.ok) throw new Error(result.message)

	const styles = strFromU8(unzipSync(result.bytes)["styles.xml"] ?? new Uint8Array(0))
	const attribute = (name: string): string => new RegExp(`${name}="([^"]*)"`).exec(styles)?.[1] ?? ""
	const size = (name: string): string => String(Math.round((Number.parseFloat(attribute(name)) / 72) * 25.4))

	return {
		lossy: result.lossy.map(String),
		page: `${size("fo:page-width")}x${size("fo:page-height")} ${attribute("style:print-orientation")}`
	}
}

describe("paper sizes", () => {
	it("are Excel's for the JIS sizes, postcards, A6 and the rotated sizes", () => {
		const sizes: readonly (readonly [number, readonly [number, number]])[] = [
			[9, [210, 297]],
			[12, [257, 364]],
			[13, [182, 257]],
			[33, [250, 353]],
			[34, [176, 250]],
			[42, [250, 353]],
			[43, [100, 148]],
			[69, [200, 148]],
			[70, [105, 148]],
			[75, [279, 216]],
			[77, [297, 210]],
			[79, [364, 257]],
			[82, [148, 200]],
			[88, [128, 182]],
			[90, [305, 279]],
			[93, [146, 215]],
			[103, [120, 309]],
			[118, [458, 324]]
		]

		expect(sizes.map(([size]) => [size, millimetres(size)])).toEqual(sizes)
		expect([50, 51, 54, 56].map(size => paperPoints(size))).toEqual([
			{ width: 9.5 * 72, height: 12 * 72 },
			{ width: 9.5 * 72, height: 15 * 72 },
			{ width: 8.5 * 72, height: 11 * 72 },
			{ width: 9.5 * 72, height: 12 * 72 }
		])
	})

	it("are unknown where no size is documented", () => {
		const unknown = Array.from({ length: 120 }, (_, index) => index + 1).filter(size => !paperSizeKnown(size))

		expect(unknown).toEqual([48, 49, 71, 72, 73, 74, 84, 85, 86, 87, 91, 92, 106, 107, 108, 119, 120])
	})

	it("carry over to OpenDocument lying as they print, a size wider than tall included", async () => {
		expect(await odsPage('paperSize="13" orientation="portrait"')).toEqual({ lossy: [], page: "182x257 portrait" })
		expect(await odsPage('paperSize="13" orientation="landscape"')).toEqual({ lossy: [], page: "257x182 landscape" })
		expect(await odsPage('paperSize="77" orientation="portrait"')).toEqual({ lossy: [], page: "297x210 portrait" })
		expect(await odsPage('paperSize="77" orientation="landscape"')).toEqual({ lossy: [], page: "297x210 landscape" })
		expect(await odsPage('paperSize="4" orientation="landscape"')).toEqual({ lossy: [], page: "432x279 landscape" })
		expect((await odsPage('paperSize="71"')).lossy).not.toEqual([])
	})
})
