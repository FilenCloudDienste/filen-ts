import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { odsToXlsx } from "../core/ods/convert/toXlsx"
import { xlsToXlsx } from "../core/xls/index"
import { idBlocks, newVml, vmlBlockCount } from "../core/xlsx/comments/vml"
import { xlsFile, xlsNumber, xlsRecord, xlsWorkbookStream } from "./encryption/xls"
import { odsBytes, table } from "./odsFixtures"

// A legacy drawing's shape ids stay in the id blocks its o:idmap names (1024 ids each), and no two drawings of a
// workbook share an id, however many notes a sheet has.

const MANY = 1100

interface Drawing {
	readonly blocks: readonly number[]
	readonly ids: readonly number[]
}

function drawing(text: string): Drawing {
	return {
		blocks: idBlocks(/<o:idmap\b[^>]*\sdata="([^"]*)"/.exec(text)?.[1] ?? ""),
		ids: [...text.matchAll(/\sid="_x0000_s(\d+)"/g)].map(match => Number(match[1]))
	}
}

function drawings(xlsx: Uint8Array): Drawing[] {
	return Object.entries(unzipSync(xlsx))
		.filter(([name]) => name.endsWith(".vml"))
		.sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
		.map(([, bytes]) => drawing(strFromU8(bytes)))
}

function expectSound(parts: readonly Drawing[]): void {
	const ids = parts.flatMap(part => part.ids)

	for (const part of parts) expect(part.ids.filter(id => !part.blocks.includes(Math.floor(id / 1024)))).toEqual([])

	expect(new Set(ids).size).toBe(ids.length)
	expect(new Set(parts.flatMap(part => part.blocks)).size).toBe(parts.reduce((sum, part) => sum + part.blocks.length, 0))
}

const u16 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff]
const latin = (text: string): number[] => Array.from(text, c => c.charCodeAt(0))
const record = (id: number, bytes: readonly number[]): Uint8Array => xlsRecord(id, Uint8Array.from(bytes))

// A BIFF8 note on a cell: its OBJ (ot 0x19, object id `id`), TXO with the text and its runs in Continue records, NOTE.
function xlsNote(row: number, col: number, id: number, text: string): Uint8Array[] {
	return [
		record(0x005d, [...u16(0x15), ...u16(0x12), ...u16(0x19), ...u16(id), ...new Array<number>(14).fill(0), ...u16(0), ...u16(0)]),
		record(0x01b6, [...u16(0x0212), ...u16(0), 0, 0, 0, 0, 0, 0, ...u16(text.length), ...u16(16), 0, 0, 0, 0]),
		record(0x003c, [0, ...latin(text)]),
		record(0x003c, new Array<number>(16).fill(0)),
		record(0x001c, [...u16(row), ...u16(col), ...u16(0), ...u16(id), ...u16(3), 0, ...latin("Ann"), 0])
	]
}

describe("note shape id blocks", () => {
	it("names every block a new drawing's ids use", () => {
		const cells = (count: number) => Array.from({ length: count }, (_, k) => ({ row: k, col: 0 }))

		expect(vmlBlockCount(0)).toBe(1)
		expect(vmlBlockCount(1022)).toBe(1)
		expect(vmlBlockCount(1023)).toBe(1)
		expect(vmlBlockCount(1024)).toBe(2)
		expect(drawing(strFromU8(newVml(3, cells(1023)))).blocks).toEqual([3])

		const two = drawing(strFromU8(newVml(3, cells(1024))))

		expect(two.blocks).toEqual([3, 4])
		expectSound([two])
		expectSound([drawing(strFromU8(newVml(1, cells(2500))))])
	})

	it("converts an .xls whose sheet has more notes than a block holds into drawings that keep to their blocks", async () => {
		const many = Array.from({ length: MANY }, (_, k) => xlsNote(k, 0, k + 1, `n${String(k)}`)).flat()
		const file = await xlsFile(
			xlsWorkbookStream([
				{ name: "Many", records: [xlsNumber(0, 0, 1), ...many] },
				{ name: "One", records: [xlsNumber(0, 0, 1), ...xlsNote(0, 0, 1, "one")] }
			])
		)
		const parts = drawings((await xlsToXlsx(file)).xlsx)

		expect(parts.map(part => part.ids.length)).toEqual([MANY, 1])
		expect(parts.map(part => part.blocks)).toEqual([[1, 2], [3]])
		expectSound(parts)
	})

	it("converts an .ods whose sheet has more notes than a block holds into drawings that keep to their blocks", async () => {
		const row = (k: number) =>
			`<table:table-row><table:table-cell office:value-type="float" office:value="1"><office:annotation><text:p>n${String(k)}</text:p></office:annotation><text:p>1</text:p></table:table-cell></table:table-row>`
		const converted = await odsToXlsx(
			odsBytes({
				body: table("Many", Array.from({ length: MANY }, (_, k) => row(k)).join("")) + table("One", row(0))
			})
		)

		if (!converted.ok) throw new Error(converted.message)

		const parts = drawings(converted.bytes)

		expect(parts.map(part => part.ids.length)).toEqual([MANY, 1])
		expect(parts.map(part => part.blocks)).toEqual([[1, 2], [3]])
		expectSound(parts)
	})
})
