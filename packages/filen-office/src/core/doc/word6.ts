import { charsetCodepage, decodeCodepage } from "../text/codepage"
import { type Bytes, le16 } from "./bytes"
import { DocError, corrupt } from "./errors"
import type { DocWord6 } from "./fib"
import type { DocFont } from "./fonts"
import type { DocRun } from "./model"
import { maxTextLength, pcdFcAt, pieceAt, type Pieces } from "./pieces"
import { OLST_SIZE } from "./props"
import { SPRM_P_CHG_TABS, operandLength } from "./sprms"
import type { SttbEntry } from "./tables"

// Word 6.0 and Word 95 files (nFib 0x0065..0x00BF): a Fib of their own, one WordDocument stream holding what later
// versions keep in the Table stream, 8-bit text in a code page, one-byte sprms and 8-bit names. Their structures are
// read here into the Word 97 forms ([MS-DOC]) the rest of the reader takes: sprms become their Word 97 equivalents.

// Language (primary LID) → Windows code page, for 8-bit text in a file whose fonts do not name a character set.
const LANGUAGE_CODEPAGES: ReadonlyMap<number, number> = new Map([
	[0x01, 1256],
	[0x02, 1251],
	[0x05, 1250],
	[0x08, 1253],
	[0x0d, 1255],
	[0x0e, 1250],
	[0x15, 1250],
	[0x18, 1250],
	[0x19, 1251],
	[0x1a, 1250],
	[0x1b, 1250],
	[0x1c, 1250],
	[0x1e, 874],
	[0x1f, 1254],
	[0x20, 1256],
	[0x22, 1251],
	[0x23, 1251],
	[0x24, 1250],
	[0x25, 1257],
	[0x26, 1257],
	[0x27, 1257],
	[0x29, 1256],
	[0x2a, 1258],
	[0x2f, 1251]
])

const MAC_CODEPAGE = 10000
const CHSE_MAC = 256

// The code page of a document's 8-bit text: Macintosh for chse 256, else its language's.
export function documentCodepage(lid: number, chse: number): number {
	if (chse === CHSE_MAC) return MAC_CODEPAGE

	// Serbian (Cyrillic) shares its primary language with Croatian.
	if (lid === 0x0c1a) return 1251

	return LANGUAGE_CODEPAGES.get(lid & 0x3ff) ?? 1252
}

// 8-bit text in `codepage`, one UTF-16 code unit per byte (a multi-byte code page reads as Windows-1252, as CPs
// count bytes).
export function decode8(data: Uint8Array, start: number, end: number, codepage: number): string {
	const text = decodeCodepage(data, start, end, codepage)

	return text.length === end - start ? text : decodeCodepage(data, start, end, 1252)
}

// Font character sets a Word 6/95 file writes for text in the document's own code page: ANSI_CHARSET (0) and
// MAC_CHARSET (77) do not name the code page there.
const DOCUMENT_CHARSETS: ReadonlySet<number> = new Set([0, 77])

// The code page of text in `font`: its character set's, or the document's for ANSI, Mac and DEFAULT_CHARSET and
// character sets without a single-byte code page.
export function fontCodepage(font: DocFont | undefined, documentCodepage: number): number {
	const codepage = font === undefined || DOCUMENT_CHARSETS.has(font.charset) ? undefined : charsetCodepage(font.charset)

	return codepage === undefined || codepage === 0 ? documentCodepage : codepage
}

// The document text with each run's bytes in its font's code page; `text` (read as Word 97's 8-bit text, which leaves
// 0x80, 0x8E and 0x9E as they are, one code unit per CP) stands where no run covers the text or a piece lies outside
// the stream.
export function decodeText6(
	word: Bytes,
	pieces: Pieces,
	runs: readonly DocRun[],
	fonts: readonly DocFont[],
	documentCodepage: number,
	text: string
): string {
	const parts: string[] = []
	let cp = 0

	for (const run of runs) {
		if (run.start < cp || run.end > text.length) continue

		if (run.start > cp) parts.push(text.slice(cp, run.start))

		const piece = pieceAt(pieces, run.start)
		const fc = piece < 0 ? -1 : pcdFcAt(pieces, piece, run.start)
		const codepage = fontCodepage(fonts[run.props.fontAscii], documentCodepage)

		parts.push(
			fc < 0 || !word.has(fc, run.end - run.start)
				? text.slice(run.start, run.end)
				: decode8(word.data, fc, fc + run.end - run.start, codepage)
		)
		cp = run.end
	}

	if (cp < text.length) parts.push(text.slice(cp))

	return parts.join("")
}

// Piece table: Clx as in Word 97 but with plain byte offsets (all text is 8-bit) and Word 6 sprms in its Prms; a
// file never fast-saved has no Clx and one piece at fcMin.
export function readPieces6(table: Bytes, fcClx: number, lcbClx: number, word: Bytes, info: DocWord6): Pieces {
	if (lcbClx === 0) {
		const length = Math.max(0, Math.min(info.fcMac, word.length) - info.fcMin)

		return {
			cps: Uint32Array.of(0, length),
			fcs: Uint32Array.of(info.fcMin),
			compressed: Uint8Array.of(1),
			prms: new Uint16Array(1),
			prcs: [],
			grpprls: [undefined],
			count: 1
		}
	}

	table.check(fcClx, lcbClx, "Clx")

	const end = fcClx + lcbClx
	const prcs: Uint8Array[] = []
	let at = fcClx

	while (at < end) {
		const clxt = table.u8(at)

		if (clxt === 0x01) {
			const cb = table.u16(at + 1)

			if (at + 3 + cb > end) throw corrupt("Prc grpprl runs past the Clx")

			prcs.push(translateGrpprl(table.data, at + 3, at + 3 + cb))
			at += 3 + cb
			continue
		}

		if (clxt !== 0x02) throw corrupt(`unknown Clx entry 0x${clxt.toString(16)}`)

		const lcb = table.u32(at + 1)
		const plc = at + 5

		if (lcb < 4 || (lcb - 4) % 12 !== 0 || !table.has(plc, lcb)) throw corrupt("PlcPcd size is invalid")

		const count = (lcb - 4) / 12
		const cps = new Uint32Array(count + 1)
		const fcs = new Uint32Array(count)
		const prms = new Uint16Array(count)
		const grpprls: (Uint8Array | undefined)[] = []
		const pcdAt = plc + 4 * (count + 1)
		let previous = 0

		for (let k = 0; k <= count; k++) {
			const cp = table.u32(plc + 4 * k)

			cps[k] = cp < previous ? previous : cp
			previous = cps[k] ?? 0
		}

		if ((cps[count] ?? 0) > maxTextLength(word.length))
			throw new DocError("tooLarge", "the piece table claims more text than the file holds")

		for (let k = 0; k < count; k++) {
			const prm = table.u16(pcdAt + 8 * k + 6)

			fcs[k] = table.u32(pcdAt + 8 * k + 2)
			prms[k] = prm
			// Prm1 names a Prc; a Prm0 holds one sprm of one-byte operand: isprm is the Word 6 sprm itself.
			grpprls.push(
				(prm & 1) === 1
					? prcs[prm >>> 1]
					: (prm & 0xfe) === 0
						? undefined
						: translateGrpprl(Uint8Array.of((prm >>> 1) & 0x7f, prm >>> 8), 0, 2)
			)
		}

		return { cps, fcs, compressed: new Uint8Array(count).fill(1), prms, prcs: [], grpprls, count }
	}

	throw corrupt("the Clx has no Pcdt")
}

// SttbfFfn: cbSttbf (the whole table's size), then per font cbFfnM1 and an FFN: ffid, wWeight, chs, ixchSzAlt, the
// 8-bit name (zero-terminated) and the alternative name.
export function readFonts6(table: Bytes, fc: number, lcb: number, codepage: number): DocFont[] {
	if (lcb < 2 || !table.has(fc, lcb)) return []

	const end = Math.min(fc + lcb, fc + table.u16(fc))
	const fonts: DocFont[] = []

	for (let at = fc + 2; at < end && fonts.length < 4096;) {
		const ffn = at + 1
		const ffnEnd = Math.min(end, ffn + table.u8(at))

		at = ffnEnd

		if (ffn + 5 > ffnEnd) {
			fonts.push(UNREADABLE_FONT)
			continue
		}

		const ffid = table.u8(ffn)
		const charset = table.u8(ffn + 3)
		const ixchSzAlt = table.u8(ffn + 4)
		const [name, after] = zeroTerminated(table.data, ffn + 5, ffnEnd, codepage)
		const altName = ixchSzAlt !== 0 && after < ffnEnd ? zeroTerminated(table.data, after, ffnEnd, codepage)[0] : ""

		fonts.push({
			name,
			altName: altName === "" ? undefined : altName,
			pitch: ffid & 3,
			trueType: (ffid & 4) !== 0,
			family: (ffid >> 4) & 7,
			weight: table.i16(ffn + 1),
			charset,
			panose: EMPTY,
			signature: EMPTY
		})
	}

	return fonts
}

const EMPTY = new Uint8Array(0)

const UNREADABLE_FONT: DocFont = Object.freeze({
	name: "",
	altName: undefined,
	pitch: 0,
	trueType: false,
	family: 0,
	weight: 0,
	charset: 0,
	panose: EMPTY,
	signature: EMPTY
})

function zeroTerminated(data: Uint8Array, at: number, end: number, codepage: number): readonly [string, number] {
	let stop = at

	while (stop < end && (data[stop] ?? 0) !== 0) stop++

	return [decode8(data, at, stop, codepage), Math.min(end, stop + 1)]
}

// An STTB of the Word 6 era: cbSttbf (the whole table's size), then length-prefixed 8-bit strings.
export function readSttb6(table: Bytes, fc: number, lcb: number, codepage: number): SttbEntry[] {
	if (lcb < 2) return []

	table.check(fc, lcb, "STTB")

	const end = Math.min(fc + lcb, fc + table.u16(fc))
	const out: SttbEntry[] = []

	for (let at = fc + 2; at < end;) {
		const cch = table.u8(at)

		if (at + 1 + cch > end) break

		out.push({ text: decode8(table.data, at + 1, at + 1 + cch, codepage), extra: EMPTY })
		at += 1 + cch
	}

	return out
}

// grpStAtnOwners: the comment authors as length-prefixed 8-bit strings.
export function readOwners6(table: Bytes, fc: number, lcb: number, codepage: number): string[] {
	const out: string[] = []

	if (lcb === 0 || !table.has(fc, lcb)) return out

	for (let at = fc; at < fc + lcb;) {
		const cch = table.u8(at)

		if (at + 1 + cch > fc + lcb) break

		out.push(decode8(table.data, at + 1, at + 1 + cch, codepage))
		at += 1 + cch
	}

	return out
}

// The bits of sprmSGprfIhdt: which header and footer stories a section has in Plcfhdd (even header, odd header, even
// footer, odd footer, first header, first footer, low bit first); 0 when the section sets none.
export function sectionHeaderBits(data: Uint8Array, start: number, end: number): number {
	let bits = 0

	forEachPrl6(data, start, end, (sprm, at) => {
		if (sprm === SPRM6_S_GPRF_IHDT) bits = data[at] ?? 0
	})

	return bits
}

const SPRM6_S_GPRF_IHDT = 153

// Operand sizes of the Word 6 sprms (as Word 6.0 and LibreOffice's Word 6/95 import read them), by ranges of sprms
// with fixed sizes. Any other sprm has a size byte; sprmPIstdPermute, sprmPicScale and sprmTDefTableShd count 3, 12
// and 1 bytes past it, sprmTDefTable and sprmTDefTable10 have a 16-bit size one larger than the rest, and
// sprmPChgTabs is sized as in Word 97.
const FIXED_SIZES: readonly (readonly [from: number, to: number, size: number])[] = [
	[0, 0, 0],
	[2, 2, 2],
	[4, 11, 1],
	[13, 14, 1],
	[16, 19, 2],
	[20, 20, 4],
	[21, 22, 2],
	[24, 25, 1],
	[26, 28, 2],
	[29, 29, 1],
	[30, 36, 2],
	[37, 37, 1],
	[38, 43, 2],
	[44, 44, 1],
	[45, 49, 2],
	[50, 51, 1],
	[52, 52, 0],
	[65, 67, 1],
	[69, 69, 2],
	[70, 70, 4],
	[71, 71, 1],
	[72, 72, 2],
	[73, 73, 3],
	[75, 75, 1],
	[80, 80, 2],
	[83, 83, 0],
	[85, 92, 1],
	[93, 93, 2],
	[94, 94, 1],
	[95, 95, 3],
	[96, 97, 2],
	[98, 98, 1],
	[99, 99, 2],
	[100, 100, 1],
	[101, 101, 2],
	[102, 102, 1],
	[104, 104, 1],
	[107, 107, 2],
	[109, 110, 2],
	[117, 119, 1],
	[121, 124, 2],
	[131, 132, 1],
	[136, 137, 3],
	[138, 139, 1],
	[140, 141, 2],
	[142, 143, 1],
	[144, 145, 2],
	[146, 147, 1],
	[148, 149, 2],
	[150, 153, 1],
	[154, 157, 2],
	[158, 159, 1],
	[160, 161, 2],
	[162, 162, 1],
	[163, 163, 0],
	[164, 171, 2],
	[182, 184, 2],
	[185, 186, 1],
	[187, 187, 12],
	[189, 189, 2],
	[192, 192, 4],
	[193, 193, 5],
	[194, 194, 4],
	[195, 195, 2],
	[196, 196, 4],
	[197, 198, 2],
	[199, 199, 5],
	[200, 200, 4]
]
const VAR_EXTRA: ReadonlyMap<number, number> = new Map([
	[3, 3],
	[120, 12],
	[191, 1]
])
const VAR = -1
const VAR2 = -2
const TABS = -3
const SIZES = new Int8Array(256).fill(VAR)

for (const [from, to, size] of FIXED_SIZES) SIZES.fill(size, from, to + 1)

SIZES[23] = TABS
SIZES[188] = VAR2
SIZES[190] = VAR2

// The Word 97 sprm each Word 6 sprm becomes when its operand carries over unchanged ([MS-DOC] §2.6); sprms with no
// Word 97 form, or one this reader does not take, are left out. Borders, cells, fonts, symbols and pictures convert
// below.
export const WORD6_SPRMS: ReadonlyMap<number, number> = new Map([
	[2, 0x4600],
	[4, 0x2602],
	[5, 0x2403],
	[7, 0x2405],
	[8, 0x2406],
	[9, 0x2407],
	[13, 0x240a],
	[14, 0x240c],
	[15, 0xc60d],
	[16, 0x840e],
	[17, 0x840f],
	[18, 0x4610],
	[19, 0x8411],
	[20, 0x6412],
	[21, 0xa413],
	[22, 0xa414],
	[23, 0xc615],
	[24, 0x2416],
	[25, 0x2417],
	[26, 0x8418],
	[27, 0x8419],
	[28, 0x841a],
	[29, 0x261b],
	[37, 0x2423],
	[44, 0x242a],
	[45, 0x442b],
	[46, 0x442c],
	[47, 0x442d],
	[48, 0x842e],
	[49, 0x842f],
	[50, 0x2430],
	[51, 0x2431],
	[65, 0x0800],
	[66, 0x0801],
	[67, 0x0802],
	[69, 0x4804],
	[70, 0x6805],
	[71, 0x0806],
	[72, 0x4807],
	[75, 0x080a],
	[80, 0x4a30],
	[85, 0x0835],
	[86, 0x0836],
	[87, 0x0837],
	[88, 0x0838],
	[89, 0x0839],
	[90, 0x083a],
	[91, 0x083b],
	[92, 0x083c],
	[94, 0x2a3e],
	[96, 0x8840],
	[97, 0x486d],
	[98, 0x2a42],
	[99, 0x4a43],
	[101, 0x4845],
	[104, 0x2a48],
	[107, 0x484b],
	[110, 0x484e],
	[117, 0x0855],
	[118, 0x0856],
	[131, 0x3000],
	[132, 0x3001],
	[136, 0xf203],
	[137, 0xf204],
	[138, 0x3005],
	[139, 0x3006],
	[140, 0x5007],
	[141, 0x5008],
	[142, 0x3009],
	[143, 0x300a],
	[144, 0x500b],
	[145, 0x900c],
	[147, 0x300e],
	[150, 0x3011],
	[151, 0x3012],
	[152, 0x3013],
	[154, 0x5015],
	[155, 0x9016],
	[156, 0xb017],
	[157, 0xb018],
	[158, 0x3019],
	[159, 0x301a],
	[160, 0x501b],
	[161, 0x501c],
	[162, 0x301d],
	[164, 0xb01f],
	[165, 0xb020],
	[166, 0xb021],
	[167, 0xb022],
	[168, 0x9023],
	[169, 0x9024],
	[170, 0xb025],
	[171, 0x5026],
	[182, 0x5400],
	[183, 0x9601],
	[184, 0x9602],
	[185, 0x3403],
	[186, 0x3404],
	[189, 0x9407],
	[192, 0x740a],
	[194, 0x7621],
	[195, 0x5622],
	[196, 0x7623],
	[197, 0x5624],
	[198, 0x5625]
])

// sprmPBrcTop..sprmPBrcBar (38..43) → sprmPBrcTop80..sprmPBrcBar80.
const PARA_BORDERS = [0x6424, 0x6425, 0x6426, 0x6427, 0x6428, 0x6629]
const SPRM6_P_BRC_TOP = 38
const SPRM6_P_ANLD = 12
const ANLD6_SIZE = 52
const ANLD80_SIZE = 84
const SPRM6_S_OLST_ANM = 133
const OLST_HEAD = 148
const OLST6_SIZE = 212
const SPRM6_C_PIC_LOCATION = 68
const SPRM6_C_SYMBOL = 74
const SPRM6_C_PLAIN = 83
const SPRM6_C_FTC = 93
const SPRM6_T_TABLE_BORDERS = 187
const SPRM6_T_DEF_TABLE = 190
const SPRM6_T_DEF_TABLE_SHD = 191
const SPRM6_T_SET_BRC = 193
const TC6 = 10
const TC80 = 20

// The size of a Word 6 sprm's operand at data[at] (after the sprm byte), or -1 when it runs past `end`.
function operandSize6(data: Uint8Array, at: number, end: number, sprm: number): number {
	const size = SIZES[sprm] ?? VAR
	let length: number

	if (size >= 0) length = size
	else if (size === VAR2) length = at + 2 <= end ? 2 + Math.max(0, le16(data, at) - 1) : -1
	else if (size === TABS) length = operandLength(data, at, end, SPRM_P_CHG_TABS)
	else length = at < end ? 1 + (data[at] ?? 0) + (VAR_EXTRA.get(sprm) ?? 0) : -1

	return length >= 0 && at + length <= end ? length : -1
}

// Calls `visit` for each Word 6 Prl in data[start, end); a truncated sprm ends the walk.
export function forEachPrl6(
	data: Uint8Array,
	start: number,
	end: number,
	visit: (sprm: number, operand: number, length: number) => void
): void {
	const limit = Math.min(end, data.length)

	for (let at = start; at < limit;) {
		const sprm = data[at] ?? 0
		const length = operandSize6(data, at + 1, limit, sprm)

		if (length < 0) return

		visit(sprm, at + 1, length)
		at += 1 + length
	}
}

// Brc of Word 6 (16 bits: dxpLineWidth:3, brcType:2, fShadow:1, ico:5, dxpSpace:5) as a Brc80. A width of 6 or 7
// names a dotted or dashed line one unit wide; the unit is 0.75 pt, six eighths of a point.
function pushBrc80(out: number[], value: number): void {
	if (value === 0) {
		out.push(0, 0, 0, 0)
		return
	}

	let width = value & 7
	let type = (value >> 3) & 3

	if (width > 5) {
		type = width
		width = 1
	}

	out.push(width * 6, type, (value >> 6) & 0x1f, ((value >> 11) & 0x1f) | (((value >> 5) & 1) << 5))
}

function push16(out: number[], value: number): void {
	out.push(value & 0xff, (value >> 8) & 0xff)
}

// TDefTable (§2.9.321 TDefTableOperand): itcMac, rgdxaCenter, then 10-byte TCs (rgf, four Brcs) → TC80s.
function pushDefTable(out: number[], data: Uint8Array, at: number, end: number): void {
	const columns = data[at] ?? 0
	const centersEnd = at + 1 + 2 * (columns + 1)

	if (centersEnd > end) return

	const cells = Math.min(columns, Math.floor((end - centersEnd) / TC6))
	const size = 1 + 2 * (columns + 1) + TC80 * cells

	push16(out, 0xd608)
	push16(out, size + 1)

	for (let k = at; k < centersEnd; k++) out.push(data[k] ?? 0)

	for (let cell = 0; cell < cells; cell++) {
		const tc = centersEnd + TC6 * cell

		push16(out, le16(data, tc))
		push16(out, 0)

		for (let side = 0; side < 4; side++) pushBrc80(out, le16(data, tc + 2 + 2 * side))
	}
}

// A Word 6 grpprl as the equivalent Word 97 grpprl.
export function translateGrpprl(data: Uint8Array, start: number, end: number): Uint8Array {
	const out: number[] = []

	forEachPrl6(data, start, end, (sprm, at, length) => {
		const target = WORD6_SPRMS.get(sprm)

		if (target !== undefined) {
			push16(out, target)

			for (let k = 0; k < length; k++) out.push(data[at + k] ?? 0)

			return
		}

		if (sprm >= SPRM6_P_BRC_TOP && sprm < SPRM6_P_BRC_TOP + PARA_BORDERS.length) {
			push16(out, PARA_BORDERS[sprm - SPRM6_P_BRC_TOP] ?? 0)
			pushBrc80(out, le16(data, at))

			return
		}

		switch (sprm) {
			case SPRM6_P_ANLD:
				// ANLD → ANLD80: the same 20 bytes, then the 32 characters as 16-bit units.
				if (length >= 1 + ANLD6_SIZE) {
					push16(out, 0xc63e)
					out.push(ANLD80_SIZE)

					for (let k = 1; k <= 20; k++) out.push(data[at + k] ?? 0)
					for (let k = 21; k <= ANLD6_SIZE; k++) push16(out, data[at + k] ?? 0)
				}
				break
			case SPRM6_S_OLST_ANM:
				// OLST → OLST80: the nine ANLVs and four flag bytes, then the first 32 characters as 16-bit units.
				if (length >= 1 + OLST6_SIZE) {
					push16(out, 0xd202)
					out.push(OLST_SIZE)

					for (let k = 1; k <= OLST_HEAD; k++) out.push(data[at + k] ?? 0)
					for (let k = 0; k < 32; k++) push16(out, data[at + 1 + OLST_HEAD + k] ?? 0)
				}
				break
			case SPRM6_C_PIC_LOCATION:
				if (length >= 5) {
					push16(out, 0x6a03)

					for (let k = 1; k < 5; k++) out.push(data[at + k] ?? 0)
				}
				break
			case SPRM6_C_SYMBOL:
				// ftc, then the character as a byte; a symbol font's characters sit at U+F000 + byte in Word 97.
				if (length >= 4) {
					const char = data[at + 3] ?? 0

					push16(out, 0x6a09)
					push16(out, le16(data, at + 1))
					push16(out, char >= 0x20 ? 0xf000 + char : char)
				}
				break
			case SPRM6_C_PLAIN:
				push16(out, 0x2a33)
				out.push(0)
				break
			case SPRM6_C_FTC: {
				// One font for every script.
				const ftc = le16(data, at)

				for (const font of [0x4a4f, 0x4a50, 0x4a51]) {
					push16(out, font)
					push16(out, ftc)
				}
				break
			}
			case SPRM6_T_TABLE_BORDERS:
				push16(out, 0xd605)
				out.push(24)

				for (let side = 0; side < 6; side++) pushBrc80(out, le16(data, at + 2 * side))
				break
			case SPRM6_T_DEF_TABLE:
				pushDefTable(out, data, at + 2, at + length)
				break
			case SPRM6_T_DEF_TABLE_SHD: {
				// One 16-bit SHD per cell, as in an Shd80; a spare byte follows the bytes its size byte counts.
				const cb = length - 2

				push16(out, 0xd609)
				out.push(cb)

				for (let k = 1; k <= cb; k++) out.push(data[at + k] ?? 0)
				break
			}
			case SPRM6_T_SET_BRC:
				push16(out, 0xd620)
				out.push(7, data[at] ?? 0, data[at + 1] ?? 0, (data[at + 2] ?? 0) & 0x0f)
				pushBrc80(out, le16(data, at + 3))
				break
		}
	})

	return Uint8Array.from(out)
}

// The ATRD of Word 6 (20 bytes): xstUsrInitl as a length byte and up to 9 bytes, ibst, ak, grfbmc, lTagBkmk.
export const ATRD6_SIZE = 20

export function atrd6Initials(table: Bytes, at: number, codepage: number): string {
	const cch = Math.min(9, table.u8(at))

	return decode8(table.data, at + 1, at + 1 + cch, codepage)
}

// The FKP pages of a Word 6 PlcfBte, whose page numbers are 16-bit. A PlcfBte with fewer entries than cpnBte (Word 6
// may leave it incomplete) gives way to cpnBte pages from pnFirst on.
export function bte6Pages(table: Bytes, fc: number, lcb: number, pnFirst: number, cpnBte: number): number[] {
	const stored = lcb >= 4 ? Math.floor((lcb - 4) / 6) : 0

	if (stored < cpnBte) return Array.from({ length: cpnBte }, (_, k) => pnFirst + k)

	if (lcb === 0) return []

	if ((lcb - 4) % 6 !== 0 || !table.has(fc, lcb)) throw corrupt("PlcBte size is invalid")

	const pnAt = fc + 4 * (stored + 1)

	return Array.from({ length: stored }, (_, k) => table.u16(pnAt + 2 * k))
}
