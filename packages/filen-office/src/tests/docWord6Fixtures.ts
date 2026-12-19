import { cfbBytes } from "@filen/office/core/cfb"
import { FC, type FcName } from "../core/doc/fib"

// Builds small Word 6.0/95 documents for reader tests: the Word 6 Fib, 8-bit text at fcMin, one CHPX and one PAPX
// FKP page with Word 6 sprms, and further structures given as raw bytes, all in the WordDocument stream.

export const TEXT_AT = 0x300
const CHPX_PN = 2
const PAPX_PN = 3
// Free for picture data (PICF) the test points at.
export const DATA_AT = 0x800
const STRUCTURES_AT = 0x2000

export interface Word6Spec {
	// 8-bit text; each code unit is one byte.
	readonly text: string
	readonly nFib?: number
	readonly wIdent?: number
	readonly lid?: number
	readonly chse?: number
	readonly flags?: number
	readonly ccp?: Partial<Record<"text" | "ftn" | "hdd" | "mcr" | "atn" | "edn" | "txbx" | "hdrTxbx", number>>
	// CP ranges (CP = byte offset from fcMin without a Clx) with Word 6 grpprls.
	readonly runs?: readonly { readonly start: number; readonly end: number; readonly grpprl: readonly number[] }[]
	readonly paragraphs?: readonly { readonly end: number; readonly istd?: number; readonly grpprl?: readonly number[] }[]
	// The section's Word 6 grpprl (one section over the main text).
	readonly sepx?: readonly number[]
	readonly structures?: Partial<Record<FcName, Uint8Array>>
	// Picture data written at DATA_AT.
	readonly data?: Uint8Array
	// PlcfBte with no entries: cpnBte alone names the pages.
	readonly bteOmitted?: boolean
}

class Writer {
	bytes: number[] = []

	u8(value: number): this {
		this.bytes.push(value & 0xff)
		return this
	}

	u16(value: number): this {
		return this.u8(value).u8(value >>> 8)
	}

	u32(value: number): this {
		return this.u16(value & 0xffff).u16(value >>> 16)
	}

	raw(values: ArrayLike<number>): this {
		for (let k = 0; k < values.length; k++) this.bytes.push((values[k] ?? 0) & 0xff)
		return this
	}

	array(): Uint8Array {
		return Uint8Array.from(this.bytes)
	}
}

function chpxPage(runs: readonly { readonly fcStart: number; readonly fcEnd: number; readonly grpprl: readonly number[] }[]): Uint8Array {
	const page = new Uint8Array(512)
	const view = new DataView(page.buffer)
	let top = 511

	runs.forEach((run, k) => {
		view.setUint32(4 * k, run.fcStart, true)
		view.setUint32(4 * (k + 1), run.fcEnd, true)

		if (run.grpprl.length === 0) return

		top -= 1 + run.grpprl.length
		top &= ~1
		page[top] = run.grpprl.length
		page.set(run.grpprl, top + 1)
		page[4 * (runs.length + 1) + k] = top / 2
	})

	page[511] = runs.length

	return page
}

// Word 6 PapxInFkp: cw, then istd and the grpprl in 2 * cw bytes; BxPaps are 7 bytes.
function papxPage(
	paragraphs: readonly { readonly fcStart: number; readonly fcEnd: number; readonly istd: number; readonly grpprl: readonly number[] }[]
): Uint8Array {
	const page = new Uint8Array(512)
	const view = new DataView(page.buffer)
	let top = 511

	paragraphs.forEach((paragraph, k) => {
		view.setUint32(4 * k, paragraph.fcStart, true)
		view.setUint32(4 * (k + 1), paragraph.fcEnd, true)

		const body = [paragraph.istd & 0xff, paragraph.istd >>> 8, ...paragraph.grpprl]

		if (body.length % 2 === 1) body.push(0)

		top -= 1 + body.length
		top &= ~1
		page[top] = body.length / 2
		page.set(body, top + 1)
		page[4 * (paragraphs.length + 1) + 7 * k] = top / 2
	})

	page[511] = paragraphs.length

	return page
}

function bte(fcStart: number, fcEnd: number, pn: number, omitted: boolean): Uint8Array {
	return omitted ? new Writer().u32(fcStart).array() : new Writer().u32(fcStart).u32(fcEnd).u16(pn).array()
}

export async function buildWord6(spec: Word6Spec): Promise<Uint8Array> {
	const length = spec.text.length
	const fcEnd = TEXT_AT + length
	const stream = new Uint8Array(STRUCTURES_AT)

	for (let k = 0; k < length; k++) stream[TEXT_AT + k] = spec.text.charCodeAt(k) & 0xff

	const runs = (spec.runs ?? [{ start: 0, end: length, grpprl: [] }]).map(run => ({
		fcStart: TEXT_AT + run.start,
		fcEnd: TEXT_AT + run.end,
		grpprl: run.grpprl
	}))
	let start = 0
	const paragraphs = (spec.paragraphs ?? [{ end: length }]).map(paragraph => {
		const out = { fcStart: TEXT_AT + start, fcEnd: TEXT_AT + paragraph.end, istd: paragraph.istd ?? 0, grpprl: paragraph.grpprl ?? [] }

		start = paragraph.end

		return out
	})

	stream.set(chpxPage(runs), CHPX_PN * 512)
	stream.set(papxPage(paragraphs), PAPX_PN * 512)

	if (spec.data !== undefined) stream.set(spec.data, DATA_AT)

	const tail = new Writer()
	const pairs = new Map<number, readonly [number, number]>()
	const place = (name: FcName, bytes: Uint8Array): void => {
		pairs.set(FC[name], [STRUCTURES_AT + tail.bytes.length, bytes.length])
		tail.raw(bytes)

		if (tail.bytes.length % 2 === 1) tail.u8(0)
	}

	place("plcfBteChpx", bte(TEXT_AT, fcEnd, CHPX_PN, spec.bteOmitted === true))
	place("plcfBtePapx", bte(TEXT_AT, fcEnd, PAPX_PN, spec.bteOmitted === true))

	if (spec.sepx !== undefined) {
		const sepxAt = STRUCTURES_AT + tail.bytes.length

		tail.u16(spec.sepx.length).raw(spec.sepx)

		if (tail.bytes.length % 2 === 1) tail.u8(0)

		place(
			"plcfSed",
			new Writer()
				.u32(0)
				.u32(spec.ccp?.text ?? length)
				.u16(0)
				.u32(sepxAt)
				.u16(0)
				.u32(0xffffffff)
				.array()
		)
	}

	for (const [name, bytes] of Object.entries(spec.structures ?? {}) as [FcName, Uint8Array][]) place(name, bytes)

	const fib = new DataView(stream.buffer)
	const ccp = { text: length, ftn: 0, hdd: 0, mcr: 0, atn: 0, edn: 0, txbx: 0, hdrTxbx: 0, ...spec.ccp }

	fib.setUint16(0, spec.wIdent ?? 0xa5dc, true)
	fib.setUint16(2, spec.nFib ?? 0x65, true)
	fib.setUint16(6, spec.lid ?? 0x0409, true)
	fib.setUint16(10, spec.flags ?? 0, true)
	fib.setUint16(0x14, spec.chse ?? 0, true)
	fib.setUint32(0x18, TEXT_AT, true)
	fib.setUint32(0x1c, fcEnd, true)
	fib.setUint32(0x20, STRUCTURES_AT + tail.bytes.length, true)
	;[ccp.text, ccp.ftn, ccp.hdd, ccp.mcr, ccp.atn, ccp.edn, ccp.txbx, ccp.hdrTxbx].forEach((value, k) =>
		fib.setInt32(0x34 + 4 * k, value, true)
	)
	fib.setUint16(0x18a, CHPX_PN, true)
	fib.setUint16(0x18c, PAPX_PN, true)
	fib.setUint16(0x18e, 1, true)
	fib.setUint16(0x190, 1, true)

	for (const [index, [fc, lcb]] of pairs) {
		const at = index < 38 ? 0x58 + 8 * index : 0x192 + 8 * (index - 38)

		fib.setUint32(at, fc, true)
		fib.setUint32(at + 4, lcb, true)
	}

	const word = new Uint8Array(STRUCTURES_AT + tail.bytes.length)

	word.set(stream)
	word.set(tail.bytes, STRUCTURES_AT)

	return cfbBytes([{ path: ["WordDocument"], bytes: word }])
}

// Word 6 Prls: a one-byte sprm, then its operand.
export const prl6 = {
	u8: (sprm: number, value: number): number[] => [sprm, value & 0xff],
	u16: (sprm: number, value: number): number[] => [sprm, value & 0xff, (value >>> 8) & 0xff],
	u32: (sprm: number, value: number): number[] => [
		sprm,
		value & 0xff,
		(value >>> 8) & 0xff,
		(value >>> 16) & 0xff,
		(value >>> 24) & 0xff
	],
	sized: (sprm: number, bytes: readonly number[]): number[] => [sprm, bytes.length, ...bytes]
}

export interface Style6 {
	readonly name: string
	readonly stk: 1 | 2
	readonly base?: number
	readonly papx?: readonly number[]
	readonly chpx?: readonly number[]
}

// A Word 6 STSH: a 14-byte STSHI with one default font, 8-byte STD bases, 8-bit names.
export function stsh6(styles: readonly (Style6 | undefined)[], ftc = 0): Uint8Array {
	const out = new Writer().u16(14).u16(styles.length).u16(8).u16(1).u16(0x4b).u16(0x0f).u16(0).u16(ftc)

	for (const style of styles) {
		if (style === undefined) {
			out.u16(0)
			continue
		}

		const std = new Writer()
		const cupx = style.stk === 1 ? 2 : 1

		std.u16(0x0ffe)
			.u16(style.stk | ((style.base ?? 0x0fff) << 4))
			.u16(cupx)
			.u16(0)
		std.u8(style.name.length)

		for (let k = 0; k < style.name.length; k++) std.u8(style.name.charCodeAt(k))

		std.u8(0)

		const pad = (): void => {
			if (std.bytes.length % 2 === 1) std.u8(0)
		}

		pad()

		if (style.stk === 1) {
			const papx = style.papx ?? []

			std.u16(2 + papx.length)
				.u16(0)
				.raw(papx)
			pad()
		}

		const chpx = style.chpx ?? []

		std.u16(chpx.length).raw(chpx)
		pad()
		out.u16(std.bytes.length).raw(std.bytes)
	}

	return out.array()
}

// A Word 6 SttbfFfn: its size, then per font cbFfnM1, ffid, wWeight, chs, ixchSzAlt and the zero-terminated name.
export function fonts6(fonts: readonly { readonly name: string; readonly charset: number }[]): Uint8Array {
	const body = new Writer()

	for (const font of fonts) {
		body.u8(5 + font.name.length + 1)
			.u8(0x12)
			.u16(400)
			.u8(font.charset)
			.u8(0)

		for (let k = 0; k < font.name.length; k++) body.u8(font.name.charCodeAt(k))

		body.u8(0)
	}

	return new Writer()
		.u16(2 + body.bytes.length)
		.raw(body.bytes)
		.array()
}

// A Word 6 ANLD as sprmPAnld: nfc, the texts before and after the number, fPrev, iStartAt, ftc.
export function anld6(options: {
	readonly nfc?: number
	readonly before?: string
	readonly after?: string
	readonly prev?: boolean
	readonly start?: number
	readonly ftc?: number
}): number[] {
	const before = options.before ?? ""
	const after = options.after ?? ""
	const out = new Writer()
		.u8(options.nfc ?? 0)
		.u8(before.length)
		.u8(after.length)
		.u8(options.prev === true ? 0x04 : 0)
		.u8(0)
		.u8(0)
		.u16(options.ftc ?? 0)
		.u16(0)
		.u16(options.start ?? 1)
		.u16(0)
		.u16(0)
		.u32(0)
	const text = before + after

	for (let k = 0; k < 32; k++) out.u8(k < text.length ? text.charCodeAt(k) : 0)

	return [12, 52, ...out.bytes]
}
