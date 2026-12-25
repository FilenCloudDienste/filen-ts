import { describe, expect, it } from "vitest"
import { applyPara, applyTable, defaultPara, defaultRow, type DocPara, type DocRow } from "../core/doc/props"
import { forEachPrl, operandLength, readPrls, SPRM_NAMES, sprmName, sprmSgc } from "../core/doc/sprms"
import { prl } from "./docFixtures"

function walk(bytes: readonly number[]): [string, number][] {
	const data = Uint8Array.from(bytes)
	const out: [string, number][] = []

	forEachPrl(data, 0, data.length, (sprm, _at, length) => out.push([sprmName(sprm), length]))

	return out
}

function para(...layers: readonly (readonly number[])[]): DocPara {
	const out = defaultPara()

	for (const layer of layers) applyPara(out, Uint8Array.from(layer), 0, layer.length)

	return out
}

// A row of two cells (0, 1000, 2500) with an Ico border of colour `ico` on every side of the first, then `layers`.
function row(ico: number, ...layers: readonly (readonly number[])[]): DocRow {
	const out = defaultRow()
	const single = [6, 1, ico, 0]
	const tc80s = [0, 0, 0, 0, ...single, ...single, ...single, ...single, ...new Array<number>(20).fill(0)]
	const defTable = [0x08, 0xd6, 1 + 1 + 6 + 40, 0, 2, 0, 0, 0xe8, 0x03, 0xc4, 0x09, ...(ico === 0 ? [] : tc80s)]
	const first = ico === 0 ? [0x08, 0xd6, 8, 0, ...defTable.slice(4)] : defTable

	for (const layer of [first, ...layers]) applyTable(out, Uint8Array.from(layer), 0, layer.length)

	return out
}

const sized = (sprm: number, bytes: readonly number[]): number[] => [sprm & 0xff, sprm >>> 8, bytes.length, ...bytes]

describe("sprm operands", () => {
	it("sizes operands by spra", () => {
		// spra 0 toggle, 1 byte, 2 word, 3 dword, 7 three bytes, 6 variable (size byte first).
		expect(
			walk([0x35, 0x08, 1, 0x48, 0x2a, 2, 0x43, 0x4a, 24, 0, 0x03, 0x6a, 1, 2, 3, 4, 0x6f, 0xe8, 9, 9, 9, 0x71, 0xca, 2, 7, 7])
		).toEqual([
			["sprmCFBold", 1],
			["sprmCIss", 1],
			["sprmCHps", 2],
			["sprmCPicLocation", 4],
			["sprm0xe86f", 3],
			["sprmCShd", 3]
		])
	})

	it("sizes sprmTDefTable by its 2-byte cb and sprmPChgTabs by its delete and add counts", () => {
		const defTable = [0x08, 0xd6, 6, 0, 1, 0, 0, 0x10, 0x0e]
		// cb 255: one deleted tab (4 bytes), one added tab (3 bytes).
		const chgTabs = [0x15, 0xc6, 255, 1, 0x10, 0, 0x20, 0, 1, 0x30, 0, 0]

		expect(walk([...defTable, ...chgTabs])).toEqual([
			["sprmTDefTable", 7],
			["sprmPChgTabs", 10]
		])
	})

	it("stops at a Prl that runs past the grpprl and keeps what precedes it", () => {
		expect(walk([0x35, 0x08, 1, 0x43, 0x4a, 24])).toEqual([["sprmCFBold", 1]])
		expect(operandLength(Uint8Array.of(9), 0, 1, 0x6a03)).toBe(-1)
	})

	it("lists every sprm of the specification once with a valid sgc", () => {
		expect(SPRM_NAMES.size).toBe(322)

		for (const sprm of SPRM_NAMES.keys()) expect([1, 2, 3, 4, 5]).toContain(sprmSgc(sprm))
	})

	it("reads tab stops added and removed by sprmPChgTabsPapx", () => {
		const para = defaultPara()
		// Add tabs at 720 (left) and 1440 (right, dot leader); then delete 720.
		const add = Uint8Array.of(0x0d, 0xc6, 8, 0, 2, 0xd0, 0x02, 0xa0, 0x05, 0, 0x0a)
		const remove = Uint8Array.of(0x0d, 0xc6, 4, 1, 0xd0, 0x02, 0)

		applyPara(para, add, 0, add.length)
		expect(para.tabs).toEqual([
			{ position: 720, align: 0, leader: 0 },
			{ position: 1440, align: 2, leader: 1 }
		])

		applyPara(para, remove, 0, remove.length)
		expect(para.tabs).toEqual([{ position: 1440, align: 2, leader: 1 }])
	})

	it("defines row cells from sprmTDefTable and inserts and merges cells", () => {
		const row = defaultRow()
		// Two columns: edges 0, 1000, 2500; no TC80s.
		const defTable = [0x08, 0xd6, 8, 0, 2, 0, 0, 0xe8, 0x03, 0xc4, 0x09]
		const insert = [0x21, 0x76, 1, 1, 0xf4, 0x01]
		const merge = [0x24, 0x56, 0, 2]
		const data = Uint8Array.from([...defTable, ...insert, ...merge])

		applyTable(row, data, 0, data.length)

		expect(row.cells.map(cell => [cell.left, cell.right, cell.horzMerge])).toEqual([
			[0, 1000, 1],
			[1000, 1500, 2],
			[1500, 3000, 0]
		])
		expect(readPrls(data, 0, data.length).map(item => sprmName(item.sprm))).toEqual(["sprmTDefTable", "sprmTInsert", "sprmTMerge"])
	})
})

describe("physical and logical sides", () => {
	const RTL = prl.u8(0x2441, 1)
	const sides = ({ jc, left, right }: DocPara): readonly number[] => [jc, left, right]

	it("mirrors sprmPJc80 in a right-to-left paragraph, whichever comes first", () => {
		expect(para([...prl.u8(0x2403, 2), ...RTL]).jc).toBe(0)
		expect(para([...RTL, ...prl.u8(0x2403, 2)]).jc).toBe(0)
		expect(para([...prl.u8(0x2403, 0), ...RTL]).jc).toBe(2)
		expect([1, 3, 5].map(jc => para([...prl.u8(0x2403, jc), ...RTL]).jc)).toEqual([1, 3, 3])
		expect(para(prl.u8(0x2403, 2)).jc).toBe(2)
	})

	it("keeps logical justification and an unset one in a right-to-left paragraph", () => {
		expect(para(RTL).jc).toBe(0)
		expect(para([...prl.u8(0x2461, 2), ...RTL]).jc).toBe(2)
		expect(para([...prl.u8(0x2403, 2), ...RTL, ...prl.u8(0x2461, 2)]).jc).toBe(2)
		expect(para([...prl.u8(0x2461, 2), ...RTL, ...prl.u8(0x2403, 2)]).jc).toBe(0)
	})

	it("mirrors the physical indents, a later one of the same side winning", () => {
		expect(sides(para([...prl.u16(0x840f, 720), ...RTL]))).toEqual([0, 0, 720])
		expect(sides(para([...prl.u16(0x840e, 360), ...prl.u16(0x840f, 720), ...RTL]))).toEqual([0, 360, 720])
		expect(sides(para([...prl.u16(0x840e, 720), ...prl.u16(0x845e, 720), ...RTL]))).toEqual([0, 720, 0])
		expect(sides(para([...prl.u16(0x845e, 100), ...prl.u16(0x840e, 720), ...RTL]))).toEqual([0, 720, 0])
		expect(sides(para([...prl.u16(0x840f, 720), ...prl.u16(0x840e, 360)]))).toEqual([0, 720, 360])
	})

	it("nests physically with sprmPNest80 and logically with sprmPNest", () => {
		expect(sides(para([...prl.u16(0x840f, 720), ...prl.u16(0x4610, 100), ...RTL]))).toEqual([0, 0, 820])
		expect(sides(para([...prl.u16(0x845e, 720), ...prl.u16(0x465f, 100), ...RTL]))).toEqual([0, 820, 0])
		expect(sides(para([...prl.u16(0x840f, 720), ...prl.u16(0x4610, 100)]))).toEqual([0, 820, 0])
	})

	it("keeps the first line and the indents in characters on their side", () => {
		const both = para([...prl.u16(0x8411, -360), ...prl.u16(0x4456, 200), ...prl.u16(0x4455, 100), ...RTL])

		expect([both.firstLine, both.leftChars, both.rightChars]).toEqual([-360, 200, 100])
		// A physical left indent replaces the characters of the side it is on.
		expect(para([...prl.u16(0x4456, 200), ...prl.u16(0x4455, 100), ...RTL, ...prl.u16(0x840f, 720)])).toMatchObject({
			leftChars: 200,
			right: 720,
			rightChars: undefined
		})
	})

	it("follows a direction that a later layer changes", () => {
		const style = [...prl.u8(0x2403, 2), ...prl.u16(0x840f, 720), ...RTL]

		expect(sides(para(style))).toEqual([0, 0, 720])
		expect(sides(para(style, prl.u8(0x2441, 0)))).toEqual([2, 720, 0])
		expect(sides(para(style, prl.u8(0x2441, 0), RTL))).toEqual([0, 0, 720])
	})

	it("mirrors sprmTJc90 in a right-to-left table and keeps sprmTJc", () => {
		const rtl = prl.u16(0x560b, 1)

		expect(row(0, [...prl.u16(0x5400, 2), ...rtl]).jc).toBe(0)
		expect(row(0, [...prl.u16(0x5400, 0), ...rtl]).jc).toBe(2)
		expect(row(0, prl.u16(0x5400, 2)).jc).toBe(2)
		expect(row(0, [...prl.u16(0x5400, 2), ...prl.u16(0x548a, 2), ...rtl]).jc).toBe(2)
		expect(row(0, prl.u16(0x5400, 2), rtl).jc).toBe(0)
		expect(row(0, rtl).jc).toBe(0)
	})
})

describe("table row and cell formatting", () => {
	// Shd80: solid dark blue and 25 % grey; the same cells as full-colour SHDs in red and auto.
	const SHD80 = sized(0xd609, [0x09 | (1 << 5), 1 << 2, 0x00, 5 << 2])
	const SHD = sized(0xd612, [0xff, 0, 0, 0, 0, 0, 0, 0xff, 1, 0, 0, 0, 0, 0xff, 0, 0, 0, 0xff, 0, 0])
	const shadings = (table: DocRow): unknown[] => table.cells.map(({ shading }) => shading)

	it("shades cells from sprmTDefTableShd80", () => {
		expect(shadings(row(0, SHD80))).toEqual([
			{ fore: 0x000080, back: 0x000000, pattern: 1 },
			{ fore: "auto", back: "auto", pattern: 5 }
		])
		expect(shadings(row(0, sized(0xd609, [0, 0, 0xff, 0xff, 9, 4])))).toEqual([undefined, undefined])
	})

	it("prefers full-colour shading, auto included, in any order and grpprl", () => {
		const full = [
			{ fore: 0xff0000, back: "auto", pattern: 1 },
			{ fore: "auto", back: "auto", pattern: 0 }
		]

		expect(shadings(row(0, [...SHD80, ...SHD]))).toEqual(full)
		expect(shadings(row(0, [...SHD, ...SHD80]))).toEqual(full)
		expect(shadings(row(0, SHD80, SHD))).toEqual(full)
		expect(shadings(row(0, SHD, SHD80))).toEqual(full)
		// A cell the full-colour sprm leaves out has no shading.
		expect(shadings(row(0, [...SHD80, ...sized(0xd612, SHD.slice(3, 13))]))).toEqual([full[0], undefined])
	})

	it("gives cell borders their full colour, side by side", () => {
		const cv = [0x00, 0x99, 0xff, 0]
		const table = row(3, [...sized(0xd61a, [...cv, ...cv]), ...sized(0xd61b, [0, 0, 0, 0xff]), ...sized(0xd61d, cv)])
		const [first, second] = table.cells

		expect([first?.borderTop, first?.borderLeft, first?.borderBottom, first?.borderRight].map(border => border?.color)).toEqual([
			0x0099ff,
			"auto",
			0x00ffff,
			0x0099ff
		])
		expect(first?.borderTop).toMatchObject({ type: 1, width: 6 })
		// No border appears, and one set later keeps its own colour.
		expect(second?.borderTop).toEqual({ type: 0, width: 0, color: "auto", space: 0, shadow: false, frame: false })
		expect(row(3, [...sized(0xd61a, cv), ...sized(0xd620, [0, 1, 1, 6, 1, 6, 0])]).cells[0]?.borderTop?.color).toBe(0xff0000)
	})

	it("reads the cells' own margins and keeps an explicit zero", () => {
		const margin = (first: number, lim: number, sides: number, twips: number, unit = 3): number[] =>
			sized(0xd632, [first, lim, sides, unit, twips & 0xff, twips >>> 8])
		const table = row(0, [...margin(0, 2, 0b1010, 0), ...margin(1, 2, 0b0010, 1134)])

		expect(table.cells.map(({ padding }) => padding)).toEqual([
			[undefined, 0, undefined, 0],
			[undefined, 1134, undefined, 0]
		])
		// ftsNil takes the cell's own margin away.
		expect(row(0, [...margin(0, 1, 1, 100), ...margin(0, 1, 1, 0, 0)]).cells[0]?.padding?.[0]).toBeUndefined()
		expect(row(0).cells[0]?.padding).toBeUndefined()
	})

	it("fits columns to their content only when sprmTFAutofit says so", () => {
		expect(row(0).autofit).toBe(false)
		expect(row(0, prl.u8(0x3615, 1)).autofit).toBe(true)
	})
})
