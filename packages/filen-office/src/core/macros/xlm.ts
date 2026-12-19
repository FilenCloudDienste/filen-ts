import { CfbError, CfbFile, isCompoundFile, type CfbEntry } from "../cfb"
import { OpcError, OpcPackage, ZipArchive, ZipError, type ByteSource } from "../opc"
import { cellName } from "../sheet/refs/cellRef"
import { codepageSupported, decodeCodepage } from "../text/codepage"
import { Namespaces, XmlError, parseXml, type XmlDocument } from "../xml"
import { MACRO_PROJECT_LIMITS } from "./limits"
import type { MacroXlm, MacroXlmFormula, MacroXlmSheet } from "./types"

// Excel 4.0 (XLM) macro sheets: detected, listed read-only, never run. In an OOXML
// workbook a macro sheet is a part related from the workbook as xlMacrosheet or xlIntlMacrosheet (or carrying a macro
// sheet content type); in a BIFF5/BIFF8 workbook (.xls) its BoundSheet record has sheet type 1. Defined names that
// Excel runs on its own (Auto_Open, Auto_Close, Auto_Activate, Auto_Deactivate, any case, with or without "_xlnm.",
// and any name starting with one of them, as Excel runs those too) are listed as written.
//
// The formulas of an OOXML (xml) macro sheet are listed as written. A BIFF or xlsb macro sheet is listed by name
// only: its formulas are parsed tokens, which are not decoded here. Whether an OOXML package is a workbook at all is
// decided from its main part's content type, so a document or presentation is never parsed here. Every byte is
// attacker data: parts are capped before they are read, the listing is capped, and malformed bytes never throw (a
// workbook part that cannot be read makes the result "unreadable"; a macro sheet part that cannot be read is listed
// without formulas).

export type XlmRead =
	| { readonly kind: "none" }
	| { readonly kind: "found"; readonly xlm: MacroXlm }
	| { readonly kind: "unreadable"; readonly reason: string }

// Listing caps: sheets as for modules, formulas and their characters as for one module's source.
export const XLM_LIMITS = Object.freeze({
	sheets: MACRO_PROJECT_LIMITS.modules,
	autoNames: MACRO_PROJECT_LIMITS.modules,
	formulas: 100_000,
	formulaChars: MACRO_PROJECT_LIMITS.sourcePerModule,
	// Macro sheet part bytes parsed per workbook; later sheets are listed without formulas.
	partBytes: MACRO_PROJECT_LIMITS.projectBytes,
	// Records of the BIFF globals substream.
	biffRecords: 1_000_000
})

const NONE: XlmRead = Object.freeze({ kind: "none" })

const AUTO_NAMES = ["auto_open", "auto_close", "auto_activate", "auto_deactivate"] as const
const XLNM = "_xlnm."

// Whether Excel runs the defined name `name` on its own.
export function isXlmAutoName(name: string): boolean {
	let folded = name.toLowerCase()

	if (folded.startsWith(XLNM)) {
		folded = folded.slice(XLNM.length)
	}

	return AUTO_NAMES.some(auto => folded.startsWith(auto))
}

const SHEET_RELATIONSHIP_KINDS: ReadonlySet<string> = new Set(["xlmacrosheet", "xlintlmacrosheet"])
// Xml and binary (xlsb) macro sheet parts.
const SHEET_CONTENT_TYPES: ReadonlySet<string> = new Set([
	"application/vnd.ms-excel.macrosheet+xml",
	"application/vnd.ms-excel.intlmacrosheet+xml",
	"application/vnd.ms-excel.macrosheet",
	"application/vnd.ms-excel.intlmacrosheet"
])

// Whether a workbook relationship type is a macro sheet's (xlMacrosheet, xlIntlMacrosheet; its last segment, any
// case).
export function isXlmSheetRelationship(type: string): boolean {
	return SHEET_RELATIONSHIP_KINDS.has(type.slice(type.lastIndexOf("/") + 1).toLowerCase())
}

export function isXlmSheetContentType(type: string): boolean {
	return SHEET_CONTENT_TYPES.has(type.trim().toLowerCase())
}

class XlmRefusal extends Error {
	constructor(reason: string) {
		super(reason)

		this.name = "XlmRefusal"
	}
}

function refuse(reason: string): never {
	throw new XlmRefusal(reason)
}

function isBadBytes(error: unknown): error is Error {
	return (
		error instanceof XlmRefusal ||
		error instanceof XmlError ||
		error instanceof OpcError ||
		error instanceof ZipError ||
		error instanceof CfbError ||
		error instanceof RangeError
	)
}

async function guarded(read: () => Promise<XlmRead>): Promise<XlmRead> {
	try {
		return await read()
	} catch (error) {
		if (isBadBytes(error)) {
			return { kind: "unreadable", reason: error.message }
		}

		throw error
	}
}

// Collects what is listed, within the caps.
class Listing {
	readonly sheets: MacroXlmSheet[] = []
	readonly autoNames: string[] = []
	private formulas = 0
	private chars = 0

	addName(name: string): void {
		if (isXlmAutoName(name) && this.autoNames.length < XLM_LIMITS.autoNames) {
			this.autoNames.push(name)
		}
	}

	addSheet(name: string, formulas: readonly MacroXlmFormula[]): void {
		if (this.sheets.length < XLM_LIMITS.sheets) {
			this.sheets.push({ name, formulas })
		}
	}

	// Whether one more formula of `length` characters may be listed.
	take(length: number): boolean {
		if (this.formulas >= XLM_LIMITS.formulas || this.chars + length > XLM_LIMITS.formulaChars) {
			return false
		}

		this.formulas++
		this.chars += length

		return true
	}

	result(): XlmRead {
		return this.sheets.length === 0 && this.autoNames.length === 0
			? NONE
			: { kind: "found", xlm: { sheets: this.sheets, autoNames: this.autoNames } }
	}
}

// --- OOXML ---

const OFFICE_DOCUMENT_KIND = "officedocument"
const SPREADSHEET_NS: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/spreadsheetml/2006/main",
	"http://purl.oclc.org/ooxml/spreadsheetml/main"
])
const RELATIONSHIPS_NS = [
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships",
	"http://purl.oclc.org/ooxml/officeDocument/relationships"
] as const

function relationshipKind(type: string): string {
	return type.slice(type.lastIndexOf("/") + 1).toLowerCase()
}

function checkSize(pkg: OpcPackage, part: string, cap: number): void {
	if ((pkg.entry(part)?.uncompressedSize ?? 0) > cap) {
		refuse(`${part} is larger than the limit`)
	}
}

function childElement(document: XmlDocument, node: number, localName: string): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === localName) {
			return child
		}
	}

	return -1
}

// "A1" or "$A$1" → [row, col], 0-based; undefined for anything else.
function parseCellRef(text: string): readonly [number, number] | undefined {
	const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(text)

	if (match === null) {
		return undefined
	}

	let col = 0

	for (const char of match[1]!.toUpperCase()) {
		col = col * 26 + (char.charCodeAt(0) - 64)
	}

	return [Number(match[2]) - 1, col - 1]
}

// "A1:A10" or one cell, normalized; undefined for anything else.
function normalizedRange(text: string): string | undefined {
	const [first, second, extra] = text.split(":")
	const start = first === undefined ? undefined : parseCellRef(first)
	const end = second === undefined ? undefined : parseCellRef(second)

	if (start === undefined || extra !== undefined || (second !== undefined && end === undefined)) {
		return undefined
	}

	return end === undefined ? cellName(start[0], start[1]) : `${cellName(start[0], start[1])}:${cellName(end[0], end[1])}`
}

// The formulas of a macro sheet part (sheetData/row/c/f), in document order. A shared formula is listed once, at its
// master, under the master's range; its children (which carry no text) are not repeated.
function sheetFormulas(bytes: Uint8Array, listing: Listing): MacroXlmFormula[] {
	const document = parseXml(bytes)
	const root = document.documentElement()
	const data = root < 0 ? -1 : childElement(document, root, "sheetData")
	const formulas: MacroXlmFormula[] = []
	let row = -1

	for (let r = data < 0 ? -1 : document.firstChildElement(data); r >= 0; r = document.nextSiblingElement(r)) {
		if (document.localName(r) !== "row") {
			continue
		}

		const index = Number(document.attribute(r, "r"))

		row = Number.isInteger(index) && index >= 1 ? index - 1 : row + 1

		let col = -1

		for (let c = document.firstChildElement(r); c >= 0; c = document.nextSiblingElement(c)) {
			if (document.localName(c) !== "c") {
				continue
			}

			const at = parseCellRef(document.attribute(c, "r") ?? "")

			col = at === undefined ? col + 1 : at[1]

			const f = childElement(document, c, "f")

			if (f < 0) {
				continue
			}

			const text = document.textContent(f)

			if (text.length === 0) {
				continue
			}

			if (!listing.take(text.length)) {
				return formulas
			}

			const shared = document.attribute(f, "t") === "shared" ? normalizedRange(document.attribute(f, "ref") ?? "") : undefined

			formulas.push({ ref: shared ?? cellName(at === undefined ? row : at[0], col), formula: text })
		}
	}

	return formulas
}

type WorkbookKind = "xml" | "binary"

// How an OOXML package whose main part has `contentType` is read as a workbook, classified as the xlsx opener does
// (core/xlsx/package/open.ts): undefined for a document or presentation, whose main part is never read here;
// "binary" for an xlsb workbook; "xml" for every other type, including none, application/xml and unknown or
// parameterized types, as Filen opens those as a workbook (and saves a workbook with a macro sheet as xlsm). The size
// cap and the workbook root and namespace check bound the "xml" path.
export function ooxmlWorkbookKind(contentType: string | undefined): WorkbookKind | undefined {
	const type = contentType?.trim().toLowerCase() ?? ""

	if (
		type.includes("wordprocessingml") ||
		type.includes("presentationml") ||
		type.includes("ms-word") ||
		type.includes("ms-powerpoint")
	) {
		return undefined
	}

	return type.includes("ms-excel.sheet.binary") ? "binary" : "xml"
}

// Sheet names by relationship id, and the defined names, of a workbook.xml.
function readXmlWorkbook(bytes: Uint8Array, macroParts: ReadonlyMap<string, string>, listing: Listing): Map<string, string> | undefined {
	const workbook = parseXml(bytes)
	const namespaces = new Namespaces(workbook)
	const root = workbook.documentElement()

	if (root < 0 || workbook.localName(root) !== "workbook" || !SPREADSHEET_NS.has(namespaces.elementUri(root) ?? "")) {
		return undefined
	}

	const named = new Map<string, string>()
	const sheets = childElement(workbook, root, "sheets")

	for (let sheet = sheets < 0 ? -1 : workbook.firstChildElement(sheets); sheet >= 0; sheet = workbook.nextSiblingElement(sheet)) {
		if (workbook.localName(sheet) !== "sheet") {
			continue
		}

		const id = RELATIONSHIPS_NS.map(uri => namespaces.attribute(sheet, uri, "id")).find(value => value !== undefined)

		if (id !== undefined && macroParts.has(id) && !named.has(id)) {
			named.set(id, workbook.attribute(sheet, "name") ?? "")
		}
	}

	const definedNames = childElement(workbook, root, "definedNames")

	for (let name = definedNames < 0 ? -1 : workbook.firstChildElement(definedNames); name >= 0; name = workbook.nextSiblingElement(name)) {
		if (workbook.localName(name) === "definedName") {
			listing.addName(workbook.attribute(name, "name") ?? "")
		}
	}

	return named
}

// BIFF12 records of a workbook.bin ([MS-XLSB] §2.1.4): BrtBundleSh (a sheet) and BrtName (a defined name).
const BIFF12 = Object.freeze({
	bundleSheet: 156,
	name: 39,
	// BrtName fBuiltin.
	builtin: 0x0020,
	// XLNullableWideString's null length.
	nullString: 0xffffffff,
	// XLNameWideString's and a sheet name's longest length.
	nameChars: 255
})

function le32(data: Uint8Array, at: number): number {
	return ((data[at] ?? 0) | ((data[at + 1] ?? 0) << 8) | ((data[at + 2] ?? 0) << 16) | ((data[at + 3] ?? 0) << 24)) >>> 0
}

interface WideString {
	// Undefined for a null XLNullableWideString.
	readonly text: string | undefined
	readonly end: number
}

// A wide string of `data` at `at` (a 4-byte character count, then UTF-16LE); undefined when it does not fit the
// record or is longer than `maxChars`.
function wideString(data: Uint8Array, at: number, maxChars: number): WideString | undefined {
	if (at + 4 > data.length) {
		return undefined
	}

	const count = le32(data, at)

	if (count === BIFF12.nullString) {
		return { text: undefined, end: at + 4 }
	}

	if (count > maxChars || at + 4 + 2 * count > data.length) {
		return undefined
	}

	return { text: utf16(data, at + 4, count), end: at + 4 + 2 * count }
}

// Sheet names by relationship id, and the defined names, of a workbook.bin. Record types and sizes are 7-bit
// variable-length integers of at most 2 and 4 bytes.
function readBinaryWorkbook(data: Uint8Array, macroParts: ReadonlyMap<string, string>, listing: Listing): Map<string, string> {
	const named = new Map<string, string>()
	let at = 0

	for (let count = 1; at < data.length; count++) {
		if (count > XLM_LIMITS.biffRecords) {
			refuse("The workbook has more records than the limit")
		}

		let type = 0
		let size = 0

		for (let k = 0; ; k++) {
			if (k >= 2 || at >= data.length) {
				refuse("A workbook record is malformed")
			}

			const byte = data[at++]!

			type |= (byte & 0x7f) << (7 * k)

			if ((byte & 0x80) === 0) {
				break
			}
		}

		for (let k = 0; ; k++) {
			if (k >= 4 || at >= data.length) {
				refuse("A workbook record is malformed")
			}

			const byte = data[at++]!

			size += (byte & 0x7f) * 2 ** (7 * k)

			if ((byte & 0x80) === 0) {
				break
			}
		}

		if (at + size > data.length) {
			refuse("A workbook record is cut short")
		}

		const record = data.subarray(at, at + size)

		at += size

		if (type === BIFF12.bundleSheet) {
			// hsState (4), iTabID (4), strRelID, strName. A sheet record other writers lay out differently only names
			// a sheet: its macro sheet, if any, is still listed, by part name.
			const id = wideString(record, 8, BIFF12.nameChars)
			const name = id === undefined ? undefined : wideString(record, id.end, BIFF12.nameChars)

			if (id?.text !== undefined && name !== undefined && macroParts.has(id.text) && !named.has(id.text)) {
				named.set(id.text, name.text ?? "")
			}
		} else if (type === BIFF12.name) {
			// flags (4), chKey (1), itab (4), then the name; a built-in name is stored by its name ("Auto_Open").
			const name = wideString(record, 9, BIFF12.nameChars)

			if (name === undefined) {
				refuse("A workbook name is cut short")
			}

			listing.addName(name.text ?? "")
		}
	}

	return named
}

// The macro sheets and auto-run names of an OOXML workbook (xml or binary); "none" for a package whose main part is
// a document or presentation, decided by its content type before the part is read (ooxmlWorkbookKind), or is not a
// workbook element. Formulas are listed for the macro sheets of an
// xml workbook only: those of a binary workbook are parsed tokens, as in BIFF.
export function readXlmOoxml(pkg: OpcPackage): Promise<XlmRead> {
	return guarded(async () => {
		const main = (await pkg.relationships("")).all.find(
			relationship => !relationship.external && relationshipKind(relationship.type) === OFFICE_DOCUMENT_KIND
		)?.partName

		if (main === undefined || !pkg.has(main)) {
			return NONE
		}

		const contentTypes = await pkg.contentTypes()
		const kind = ooxmlWorkbookKind(contentTypes.typeOf(pkg.entry(main)?.name ?? main))

		if (kind === undefined) {
			return NONE
		}

		// Macro sheet parts by relationship id, in relationship order.
		const macroParts = new Map<string, string>()

		for (const relationship of (await pkg.relationships(main)).all) {
			const part = relationship.partName

			if (relationship.external || part === undefined || macroParts.has(relationship.id)) {
				continue
			}

			const partType = pkg.has(part) ? contentTypes.typeOf(pkg.entry(part)?.name ?? part) : undefined

			if (isXlmSheetRelationship(relationship.type) || (partType !== undefined && isXlmSheetContentType(partType))) {
				macroParts.set(relationship.id, part)
			}
		}

		checkSize(pkg, main, MACRO_PROJECT_LIMITS.projectBytes)

		const listing = new Listing()
		const bytes = await pkg.read(main)
		const named = kind === "xml" ? readXmlWorkbook(bytes, macroParts, listing) : readBinaryWorkbook(bytes, macroParts, listing)

		if (named === undefined) {
			return NONE
		}

		let bytesLeft = XLM_LIMITS.partBytes

		// A macro sheet no sheet element names is listed by its part name: it is never shown, but it is in the file.
		for (const [id, part] of macroParts) {
			const size = pkg.entry(part)?.uncompressedSize
			let formulas: MacroXlmFormula[] = []

			if (kind === "xml" && size !== undefined && size <= bytesLeft) {
				bytesLeft -= size

				try {
					formulas = sheetFormulas(await pkg.read(part), listing)
				} catch (error) {
					if (!isBadBytes(error)) {
						throw error
					}
				}
			}

			listing.addSheet(named.get(id) ?? part, formulas)
		}

		return listing.result()
	})
}

// --- BIFF5 / BIFF8 ---

const BIFF = Object.freeze({
	bof: 0x0809,
	eof: 0x000a,
	filePass: 0x002f,
	codepage: 0x0042,
	boundSheet: 0x0085,
	name: 0x0018,
	biff8: 0x0600,
	// BoundSheet8 dt ([MS-XLS] §2.4.28): a macro sheet.
	macroSheet: 0x01,
	// Lbl fBuiltin ([MS-XLS] §2.4.150).
	builtin: 0x0020
})

// Built-in names Excel runs on its own ([MS-XLS] §2.5.114, Lbl Name built-in indices).
const BUILTIN_AUTO_NAMES: ReadonlyMap<number, string> = new Map([
	[0x01, "Auto_Open"],
	[0x02, "Auto_Close"],
	[0x0a, "Auto_Activate"],
	[0x0b, "Auto_Deactivate"]
])

const WINDOW = 64 * 1024
const DEFAULT_CODEPAGE = 1252

// Records of a stream, read a window at a time.
class RecordReader {
	private readonly source: ByteSource
	private readonly size: number
	private window: Uint8Array = new Uint8Array(0)
	private windowStart = 0
	private at = 0

	constructor(source: ByteSource, size: number) {
		this.source = source
		this.size = size
	}

	// The next record, or undefined at the end of the stream.
	async next(): Promise<{ readonly id: number; readonly data: Uint8Array } | undefined> {
		if (this.at + 4 > this.size) {
			return undefined
		}

		const head = await this.bytes(this.at, 4)
		const id = head[0]! | (head[1]! << 8)
		const length = head[2]! | (head[3]! << 8)

		if (this.at + 4 + length > this.size) {
			refuse("A workbook record is cut short")
		}

		const data = await this.bytes(this.at + 4, length)

		this.at += 4 + length

		return { id, data }
	}

	private async bytes(offset: number, length: number): Promise<Uint8Array> {
		const end = offset + length

		if (offset < this.windowStart || end > this.windowStart + this.window.length) {
			this.windowStart = offset
			this.window = await this.source.read(offset, Math.min(Math.max(WINDOW, length), this.size - offset))
		}

		return this.window.subarray(offset - this.windowStart, end - this.windowStart)
	}
}

function le16(data: Uint8Array, at: number): number {
	return (data[at] ?? 0) | ((data[at + 1] ?? 0) << 8)
}

function latin1(data: Uint8Array, start: number, end: number): string {
	let out = ""

	for (let i = start; i < end; i++) {
		out += String.fromCharCode(data[i]!)
	}

	return out
}

function utf16(data: Uint8Array, start: number, count: number): string {
	let out = ""

	for (let i = 0; i < count; i++) {
		out += String.fromCharCode(le16(data, start + 2 * i))
	}

	return out
}

// `count` characters at `start`: BIFF8 with its high-byte flag first, BIFF5 in the workbook's codepage.
function biffString(data: Uint8Array, start: number, count: number, biff8: boolean, codepage: number): string {
	if (!biff8) {
		if (start + count > data.length) {
			refuse("A workbook string is cut short")
		}

		return decodeCodepage(data, start, start + count, codepage)
	}

	const wide = ((data[start] ?? 0) & 0x01) !== 0
	const end = start + 1 + (wide ? 2 * count : count)

	if (start >= data.length || end > data.length) {
		refuse("A workbook string is cut short")
	}

	return wide ? utf16(data, start + 1, count) : latin1(data, start + 1, end)
}

export interface XlmBiffOptions {
	// The Workbook stream was decrypted (core/xls/decrypt.ts keeps its FilePass record, which is skipped then).
	readonly decrypted?: boolean
}

// The macro sheets and auto-run names of a .xls (BIFF5 or BIFF8): the globals substream's BoundSheet and Lbl
// records. A workbook with a password to open is "unreadable" unless it was decrypted first.
export function readXlmBiff(cfb: CfbFile, options: XlmBiffOptions = {}): Promise<XlmRead> {
	return guarded(async () => {
		let entry: CfbEntry | undefined

		for (const name of ["Workbook", "Book"]) {
			const candidate = cfb.entry([name])

			if (candidate?.kind === "stream") {
				entry = candidate

				break
			}
		}

		if (entry === undefined) {
			return NONE
		}

		const reader = new RecordReader(cfb.stream(entry), entry.size)
		const first = await reader.next()

		if (first === undefined || first.id !== BIFF.bof || first.data.length < 4) {
			refuse("The workbook stream does not start with a BOF record")
		}

		const biff8 = le16(first.data, 0) >= BIFF.biff8
		const listing = new Listing()
		let codepage = DEFAULT_CODEPAGE

		for (let count = 1; ; count++) {
			if (count > XLM_LIMITS.biffRecords) {
				refuse("The workbook has more records than the limit")
			}

			const record = await reader.next()

			if (record === undefined || record.id === BIFF.eof) {
				break
			}

			const { id, data } = record

			if (id === BIFF.filePass) {
				if (options.decrypted !== true) {
					refuse("The workbook is encrypted")
				}
			} else if (id === BIFF.codepage && data.length >= 2) {
				const value = le16(data, 0)

				codepage = codepageSupported(value) ? value : DEFAULT_CODEPAGE
			} else if (id === BIFF.boundSheet) {
				// lbPlyPos (4), hsState (1), dt (1), then the name: cch (1) and its characters.
				if (data.length < 7) {
					refuse("A BoundSheet record is cut short")
				}

				if (data[5] === BIFF.macroSheet) {
					listing.addSheet(biffString(data, 7, data[6]!, biff8, codepage), [])
				}
			} else if (id === BIFF.name) {
				// flags (2), chKey (1), cch (1), cce (2), then 8 bytes (BIFF8: reserved, itab, reserved; BIFF5: ixals,
				// itab, four lengths), then the name.
				if (data.length < 15) {
					refuse("A Lbl record is cut short")
				}

				const length = data[3]!

				if ((le16(data, 0) & BIFF.builtin) !== 0) {
					// One character, the built-in index: BIFF8 after its high-byte flag, BIFF5 as a byte.
					const wide = biff8 && (data[14]! & 0x01) !== 0

					if (data.length < (biff8 ? (wide ? 17 : 16) : 15)) {
						refuse("A Lbl record is cut short")
					}

					const builtin = BUILTIN_AUTO_NAMES.get(biff8 ? (wide ? le16(data, 15) : data[15]!) : data[14]!)

					if (builtin !== undefined) {
						listing.addName(builtin)
					}
				} else {
					listing.addName(biffString(data, 14, length, biff8, codepage))
				}
			}
		}

		return listing.result()
	})
}

// --- Any file ---

// The XLM facts of a workbook from its bytes: an OOXML package or a .xls. Anything else has none.
export async function readXlm(source: ByteSource): Promise<XlmRead> {
	const head = source.size >= 8 ? await source.read(0, 8) : new Uint8Array(0)

	if (isCompoundFile(head)) {
		return guarded(async () => readXlmBiff(await CfbFile.open(source)))
	}

	if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b) {
		return NONE
	}

	return guarded(async () => {
		const zip = await ZipArchive.open(source)

		if (!zip.entries.some(entry => entry.name.toLowerCase() === "[content_types].xml")) {
			return NONE
		}

		return readXlmOoxml(await OpcPackage.open(source))
	})
}
