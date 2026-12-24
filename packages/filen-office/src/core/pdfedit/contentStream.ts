// A PDF content stream lexer for rewriting: operations with their operands and the byte range they came from, so a
// rewrite copies everything it does not change verbatim. Also used to read every string a stream carries (literal and
// hex, escapes decoded), which is how a check finds text that is not drawn as glyphs (marked-content properties).

import { decodeUtf8, encodeUtf8 } from "../xml/index"

export type PdfOperand =
	| { readonly kind: "number"; readonly value: number }
	// Its bytes as nameText reads them.
	| { readonly kind: "name"; readonly value: string }
	| { readonly kind: "string"; readonly bytes: Uint8Array }
	| { readonly kind: "array"; readonly items: readonly PdfOperand[] }
	| { readonly kind: "dict"; readonly entries: ReadonlyMap<string, PdfOperand> }
	| { readonly kind: "bool"; readonly value: boolean }
	| { readonly kind: "null" }

export interface PdfOperation {
	readonly operator: string
	readonly operands: readonly PdfOperand[]
	// Byte range in the stream, operands included.
	readonly start: number
	readonly end: number
	// An inline image whose end is a guess: what follows it may not be read as it is drawn.
	readonly unsure?: true
}

const SPACE = new Uint8Array(256)
const DELIMITER = new Uint8Array(256)

for (const code of [0, 9, 10, 12, 13, 32]) SPACE[code] = 1
for (const char of "()<>[]{}/%") DELIMITER[char.charCodeAt(0)] = 1

// \n \r \t \b \f in a literal string; any other escaped byte stands for itself.
const ESCAPES = new Map([
	[110, 10],
	[114, 13],
	[116, 9],
	[98, 8],
	[102, 12]
])

// The bytes of a name as text: UTF-8, which is how MuPDF hands out the keys of a dictionary. In a name that is not UTF-8
// each byte above ASCII becomes a lone surrogate, so no two names read alike and nameBytes gives the bytes back.
function nameText(bytes: Uint8Array): string {
	const text = decodeUtf8(bytes)
	const back = encodeUtf8(text)

	if (back.length === bytes.length && back.every((byte, index) => byte === bytes[index])) return text

	let out = ""

	for (const byte of bytes) out += String.fromCharCode(byte < 0x80 ? byte : 0xdc00 + byte)

	return out
}

// The bytes of a name operand.
export function nameBytes(name: string): Uint8Array {
	const bytes: number[] = []

	for (const char of name) {
		const code = char.codePointAt(0) ?? 0

		if (code < 0x80) bytes.push(code)
		else if (code >= 0xdc80 && code <= 0xdcff) bytes.push(code - 0xdc00)
		else bytes.push(...encodeUtf8(char))
	}

	return Uint8Array.from(bytes)
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/

// A number as MuPDF reads it: any number of leading "-", and a later "-" ends it. Null for anything else.
function numberOf(word: string): number | null {
	// Every operator and number of a stream comes by here.
	if (NUMBER.test(word)) return Number(word) || 0
	if (!/^[-+.\d]/.test(word)) return null

	const [, sign, digits = ""] = /^(\+|-*)(\d*\.?\d*)(?:-[-.\d]*)?$/.exec(word) ?? []

	if (sign === undefined || word.indexOf(".") !== word.lastIndexOf(".")) return null

	// Never NaN or -0.
	return Number(digits) * (sign.startsWith("-") ? -1 : 1) || 0
}

const isRegular = (code: number): boolean => SPACE[code] !== 1 && DELIMITER[code] !== 1
const hexValue = (code: number): number =>
	code >= 48 && code <= 57 ? code - 48 : code >= 65 && code <= 70 ? code - 55 : code >= 97 && code <= 102 ? code - 87 : -1

type Lexeme =
	| { readonly kind: "operand"; readonly value: PdfOperand }
	| { readonly kind: "keyword"; readonly value: string }
	| { readonly kind: "open"; readonly value: "[" | "<<" }
	| { readonly kind: "close"; readonly value: "]" | ">>" }

// Told of every string and comment the lexer passes, whatever operand or malformed structure it sits in.
export interface ContentListener {
	readonly string: (bytes: Uint8Array) => void
	// Without its "%".
	readonly comment: (bytes: Uint8Array) => void
}

class Lexer {
	position = 0
	readonly bytes: Uint8Array
	private readonly listener: ContentListener | undefined
	private readonly marks = new Map<string, number>()

	constructor(bytes: Uint8Array, listener?: ContentListener) {
		this.bytes = bytes
		this.listener = listener
	}

	// Where the next `mark` from `from` on ends, null without one. Remembered: images that lack theirs would each search the
	// rest of the stream.
	markEnd(mark: ">" | "~>", from: number): number | null {
		const { bytes, marks } = this
		const known = marks.get(mark) ?? 0

		if (known >= from + mark.length) return known === Infinity ? null : known

		let at = bytes.indexOf(62, from + mark.length - 1)

		while (mark === "~>" && at >= 0 && bytes[at - 1] !== 126) at = bytes.indexOf(62, at + 1)

		marks.set(mark, at < 0 ? Infinity : at + 1)

		return at < 0 ? null : at + 1
	}

	skipSpace(): void {
		const { bytes } = this

		while (this.position < bytes.length) {
			const code = bytes[this.position] ?? 0

			if (SPACE[code] === 1) {
				this.position++
			} else if (code === 37) {
				const start = this.position + 1

				while (this.position < bytes.length && bytes[this.position] !== 10 && bytes[this.position] !== 13) this.position++

				this.listener?.comment(bytes.subarray(start, this.position))
			} else {
				return
			}
		}
	}

	// The next lexeme, or null at the end.
	next(): Lexeme | null {
		this.skipSpace()

		const { bytes } = this

		if (this.position >= bytes.length) return null

		const code = bytes[this.position] ?? 0

		if (code === 40) return { kind: "operand", value: { kind: "string", bytes: this.heard(this.literal()) } }
		if (code === 60) {
			if (bytes[this.position + 1] === 60) {
				this.position += 2

				return { kind: "open", value: "<<" }
			}

			return { kind: "operand", value: { kind: "string", bytes: this.heard(this.hex()) } }
		}
		if (code === 62) {
			this.position += bytes[this.position + 1] === 62 ? 2 : 1

			return { kind: "close", value: ">>" }
		}
		if (code === 91) {
			this.position++

			return { kind: "open", value: "[" }
		}
		if (code === 93) {
			this.position++

			return { kind: "close", value: "]" }
		}
		if (code === 47) return { kind: "operand", value: { kind: "name", value: this.name() } }
		if (code === 123 || code === 125 || code === 41) {
			// Braces (PostScript calculator functions) and a stray ")" carry nothing here.
			this.position++

			return { kind: "keyword", value: String.fromCharCode(code) }
		}

		const start = this.position

		while (this.position < bytes.length && isRegular(bytes[this.position] ?? 0)) this.position++

		let word = ""

		for (let index = start; index < this.position; index++) word += String.fromCharCode(bytes[index] ?? 0)

		const number = numberOf(word)

		if (number !== null) return { kind: "operand", value: { kind: "number", value: number } }
		if (word === "true" || word === "false") return { kind: "operand", value: { kind: "bool", value: word === "true" } }
		if (word === "null") return { kind: "operand", value: { kind: "null" } }

		return { kind: "keyword", value: word }
	}

	private heard(string: Uint8Array): Uint8Array {
		this.listener?.string(string)

		return string
	}

	private literal(): Uint8Array {
		const { bytes } = this
		const out: number[] = []
		let depth = 1

		this.position++

		while (this.position < bytes.length) {
			const code = bytes[this.position++] ?? 0

			if (code === 92) {
				const escaped = bytes[this.position++] ?? 0

				if (escaped >= 48 && escaped <= 55) {
					let value = escaped - 48

					for (let digits = 1; digits < 3; digits++) {
						const next = bytes[this.position] ?? 0

						if (next < 48 || next > 55) break

						value = value * 8 + next - 48
						this.position++
					}

					out.push(value & 0xff)
				} else if (escaped === 13) {
					if (bytes[this.position] === 10) this.position++
				} else if (escaped !== 10) {
					out.push(ESCAPES.get(escaped) ?? escaped)
				}
			} else if (code === 40) {
				depth++
				out.push(code)
			} else if (code === 41) {
				depth--

				if (depth === 0) break

				out.push(code)
			} else {
				out.push(code)
			}
		}

		return Uint8Array.from(out)
	}

	private hex(): Uint8Array {
		const { bytes } = this
		const out: number[] = []
		let high = -1

		this.position++

		while (this.position < bytes.length) {
			const code = bytes[this.position++] ?? 0

			if (code === 62) break

			const value = hexValue(code)

			if (value < 0) continue
			if (high < 0) {
				high = value
			} else {
				out.push(high * 16 + value)
				high = -1
			}
		}

		if (high >= 0) out.push(high * 16)

		return Uint8Array.from(out)
	}

	private name(): string {
		const { bytes } = this
		let name = ""
		let ascii = true

		this.position++

		while (this.position < bytes.length && isRegular(bytes[this.position] ?? 0)) {
			let code = bytes[this.position++] ?? 0

			if (code === 35) {
				const high = hexValue(bytes[this.position] ?? 0)
				const low = hexValue(bytes[this.position + 1] ?? 0)

				if (high >= 0 && low >= 0) {
					code = high * 16 + low
					this.position += 2
				}
			}

			ascii &&= code < 0x80
			name += String.fromCharCode(code)
		}

		return ascii ? name : nameText(latin1(name))
	}
}

function entriesOf(items: readonly PdfOperand[]): ReadonlyMap<string, PdfOperand> {
	const entries = new Map<string, PdfOperand>()

	for (let index = 0; index + 1 < items.length; index += 2) {
		const key = items[index]
		const value = items[index + 1]

		if (key?.kind === "name" && value !== undefined) entries.set(key.value, value)
	}

	return entries
}

// Reads one composite operand after its opening lexeme.
function composite(lexer: Lexer, open: "[" | "<<"): PdfOperand {
	const items: PdfOperand[] = []

	for (;;) {
		const lexeme = lexer.next()

		if (lexeme === null || lexeme.kind === "close") break
		if (lexeme.kind === "open") items.push(composite(lexer, lexeme.value))
		else if (lexeme.kind === "operand") items.push(lexeme.value)
		// A keyword inside an array or dictionary is malformed; it is dropped.
	}

	return open === "[" ? { kind: "array", items } : { kind: "dict", entries: entriesOf(items) }
}

const OPERATORS = new Set(
	(
		"b B b* B* BDC BI BMC BT BX c cm CS cs d d0 d1 Do DP EMC ET EX f F f* G g gs h i J j K k l m M MP n q Q re RG rg ri s S " +
		"SC sc SCN scn sh T* Tc Td TD Tf Tj TJ TL Tm Tr Ts Tw Tz v w W W* y ' \""
	).split(" ")
)
// How far past an "EI" is read to tell whether it ends the image: this far, on to the first operator, but no further than
// the limit. And how many are tried before the first is taken.
const LOOK_AHEAD = 64
const LOOK_LIMIT = 4096
const MAX_ENDS = 32
const NOT_PRINTABLE = /[^!-~]/

// What the bytes after an "EI" are: "content", known operators or nothing at all; "data", more of the image; or
// "unclear", what is neither.
function readAfterEnd(bytes: Uint8Array, from: number): "content" | "data" | "unclear" {
	const to = Math.min(bytes.length, from + LOOK_LIMIT)
	const lexer = new Lexer(bytes.subarray(from, to))
	let depth = 0
	let empty = true
	let known = false
	let unknown = false
	// Between BX and EX any operator may stand.
	let lenient = false

	while (lexer.position < LOOK_AHEAD || !(known || unknown)) {
		const lexeme = lexer.next()

		if (lexeme === null) {
			if (empty && to === bytes.length) return "content"

			break
		}

		empty = false

		if (lexeme.kind === "open") depth++
		else if (lexeme.kind === "close") depth--
		// No operator that can come first takes a string.
		else if (lexeme.kind === "operand" && lexeme.value.kind === "string" && depth <= 0 && !known) return "data"

		if (lexeme.kind !== "keyword") continue
		// An "EI" without its BI: that of this image.
		if (lexeme.value === "EI" || NOT_PRINTABLE.test(lexeme.value)) return "data"
		if (OPERATORS.has(lexeme.value)) known = true
		else if (!lenient) unknown = true
		if (lexeme.value === "BX" || lexeme.value === "EX") lenient = lexeme.value === "BX"
		// Binary data again.
		if (lexeme.value === "BI") break
	}

	return known && !unknown ? "content" : "unclear"
}

const COMPONENTS = new Map([
	["G", 1],
	["DeviceGray", 1],
	["CalGray", 1],
	["I", 1],
	["Indexed", 1],
	["RGB", 3],
	["DeviceRGB", 3],
	["CalRGB", 3],
	["CMYK", 4],
	["DeviceCMYK", 4]
])

// Where an inline image's data ends by its dictionary: raw samples by their size, ASCII filters at their end mark. Null
// where that takes decoding or the page's resources.
function inlineDataEnd(lexer: Lexer, from: number, entries: ReadonlyMap<string, PdfOperand>): number | null {
	const entry = (short: string, long: string): PdfOperand | undefined => entries.get(short) ?? entries.get(long)
	const first = (operand: PdfOperand | undefined): string | null => {
		const name = operand?.kind === "array" ? operand.items[0] : operand

		return name?.kind === "name" ? name.value : null
	}
	const number = (short: string, long: string): number => {
		const operand = entry(short, long)

		return operand?.kind === "number" ? operand.value : Number.NaN
	}
	const filter = first(entry("F", "Filter"))

	if (filter === "AHx" || filter === "ASCIIHexDecode") return lexer.markEnd(">", from)
	if (filter === "A85" || filter === "ASCII85Decode") return lexer.markEnd("~>", from)
	if (filter !== null) return null

	const mask = entry("IM", "ImageMask")
	const bits =
		mask?.kind === "bool" && mask.value
			? 1
			: (COMPONENTS.get(first(entry("CS", "ColorSpace")) ?? "") ?? Number.NaN) * number("BPC", "BitsPerComponent")
	const size = Math.ceil((number("W", "Width") * bits) / 8) * number("H", "Height")

	return size >= 0 ? from + size : null
}

// The end of an inline image's data: the "EI" where its dictionary puts it, else the first one that no more data follows.
function inlineImageEnd(
	lexer: Lexer,
	from: number,
	entries: ReadonlyMap<string, PdfOperand>
): { readonly end: number; readonly unsure: boolean } {
	const { bytes } = lexer
	const isEnd = (at: number): boolean =>
		bytes[at] === 69 && bytes[at + 1] === 73 && (at + 2 >= bytes.length || !isRegular(bytes[at + 2] ?? 0))
	const dataEnd = inlineDataEnd(lexer, from, entries)

	if (dataEnd !== null) {
		let at = dataEnd

		while (SPACE[bytes[at] ?? 0] === 1 && at < bytes.length) at++

		if (isEnd(at)) return { end: at, unsure: false }
	}

	let guess = bytes.length
	let tried = 0

	for (let at = bytes.indexOf(69, from); at >= 0 && tried < MAX_ENDS; at = bytes.indexOf(69, at + 1)) {
		if (!isEnd(at)) continue

		const after = readAfterEnd(bytes, at + 2)

		if (after !== "data") return { end: at, unsure: after === "unclear" || (dataEnd !== null && at < dataEnd) }
		if (tried++ === 0) guess = at
	}

	return { end: guess, unsure: true }
}

// Reads the rest of an inline image after its BI: the dictionary, ID, the data and EI.
function inlineImage(lexer: Lexer): { readonly entries: ReadonlyMap<string, PdfOperand>; readonly unsure: boolean } {
	const { bytes } = lexer
	const pairs: PdfOperand[] = []

	for (;;) {
		const item = lexer.next()

		if (item === null || (item.kind === "keyword" && item.value === "ID")) break
		if (item.kind === "open") pairs.push(composite(lexer, item.value))
		else if (item.kind === "operand") pairs.push(item.value)
	}

	const entries = entriesOf(pairs)
	// One whitespace byte separates ID from the data, or one line end.
	const start = lexer.position + (bytes[lexer.position] === 13 && bytes[lexer.position + 1] === 10 ? 2 : 1)
	const { end, unsure } = inlineImageEnd(lexer, start, entries)

	lexer.position = Math.min(bytes.length, end + 2)

	return { entries, unsure }
}

// Every operation in the stream. An inline image (BI … ID data EI) is one operation "BI" whose operands are its
// dictionary; its data stays inside the byte range.
export function parseContent(bytes: Uint8Array): PdfOperation[] {
	const operations: PdfOperation[] = []

	for (const operation of contentOperations(bytes)) if (operation.operator !== "") operations.push(operation)

	return operations
}

// The operations of parseContent one at a time, and last, under the operator "", any operands left without one (a page's
// content may be split between them). `listener` hears an operation's strings and comments before it is yielded.
export function* contentOperations(bytes: Uint8Array, listener?: ContentListener): Generator<PdfOperation, void, undefined> {
	const lexer = new Lexer(bytes, listener)
	let operands: PdfOperand[] = []
	let start = -1

	for (;;) {
		lexer.skipSpace()

		const at = lexer.position
		const lexeme = lexer.next()

		if (lexeme === null) break
		if (start < 0) start = at
		if (lexeme.kind === "open") {
			operands.push(composite(lexer, lexeme.value))

			continue
		}
		if (lexeme.kind === "operand") {
			operands.push(lexeme.value)

			continue
		}
		if (lexeme.kind === "close") continue
		if (lexeme.value === "BI") {
			const { entries, unsure } = inlineImage(lexer)

			yield {
				operator: "BI",
				operands: [{ kind: "dict", entries }],
				start,
				end: lexer.position,
				...(unsure ? { unsure } : {})
			}
		} else {
			yield { operator: lexeme.value, operands, start, end: lexer.position }
		}

		operands = []
		start = -1
	}

	if (start >= 0) yield { operator: "", operands, start, end: lexer.position }
}

// Every string and name in the bytes, decoded from PDF escapes, hex or #xx, wherever it sits (operands, arrays,
// dictionaries).
export function contentStrings(bytes: Uint8Array): Uint8Array[] {
	const lexer = new Lexer(bytes)
	const strings: Uint8Array[] = []

	for (;;) {
		const lexeme = lexer.next()

		if (lexeme === null) break
		if (lexeme.kind === "operand" && lexeme.value.kind === "string") strings.push(lexeme.value.bytes)
		if (lexeme.kind === "operand" && lexeme.value.kind === "name") strings.push(nameBytes(lexeme.value.value))
		// Skipped: its data is binary.
		if (lexeme.kind === "keyword" && lexeme.value === "BI") inlineImage(lexer)
	}

	return strings
}

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, char => char.charCodeAt(0) & 0xff)

function writeOperand(operand: PdfOperand): string {
	switch (operand.kind) {
		case "number":
			return Number.isInteger(operand.value) ? String(operand.value) : String(Math.round(operand.value * 1e6) / 1e6)
		case "name": {
			let out = "/"

			for (const code of nameBytes(operand.value)) {
				out +=
					code < 33 || code > 126 || !isRegular(code) || code === 35
						? `#${code.toString(16).padStart(2, "0")}`
						: String.fromCharCode(code)
			}

			return out
		}
		case "string": {
			let out = "<"

			for (const byte of operand.bytes) out += byte.toString(16).padStart(2, "0")

			return `${out}>`
		}
		case "array":
			return `[${operand.items.map(writeOperand).join(" ")}]`
		case "dict":
			return `<<${[...operand.entries].map(([key, value]) => `${writeOperand({ kind: "name", value: key })} ${writeOperand(value)}`).join(" ")}>>`
		case "bool":
			return operand.value ? "true" : "false"
		case "null":
			return "null"
	}
}

// One operation written out (never used for inline images, whose data only the original bytes hold).
export function writeOperation(operator: string, operands: readonly PdfOperand[]): Uint8Array {
	return latin1([...operands.map(writeOperand), operator].join(" "))
}

// What to do with a byte range of the original stream: drop it, or replace it with new bytes.
export interface ContentEdit {
	readonly start: number
	readonly end: number
	readonly replacement?: Uint8Array
}

// The stream with the edits applied; edits must not overlap. Untouched bytes are copied verbatim.
export function spliceContent(bytes: Uint8Array, edits: readonly ContentEdit[]): Uint8Array {
	const sorted = [...edits].sort((left, right) => left.start - right.start)
	const parts: Uint8Array[] = []
	let cursor = 0

	for (const edit of sorted) {
		if (edit.start < cursor) throw new Error("overlapping content edits")

		parts.push(bytes.subarray(cursor, edit.start))

		if (edit.replacement !== undefined) parts.push(Uint8Array.of(32), edit.replacement, Uint8Array.of(32))

		cursor = edit.end
	}

	parts.push(bytes.subarray(cursor))

	let length = 0

	for (const part of parts) length += part.length

	const out = new Uint8Array(length)
	let offset = 0

	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

// The index of the EMC closing the marked-content section opened at `open` (BDC or BMC), or -1 when unbalanced.
export function sectionEnd(operations: readonly PdfOperation[], open: number): number {
	let depth = 0

	for (let index = open; index < operations.length; index++) {
		const operator = operations[index]?.operator

		if (operator === "BDC" || operator === "BMC") depth++
		else if (operator === "EMC" && --depth === 0) return index
	}

	return -1
}
