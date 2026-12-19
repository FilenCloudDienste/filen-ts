import { isExecutableName } from "@filen/shared/executables"
import { CfbError } from "../cfb/errors"
import { CfbFile, isCompoundFile, type CfbEntry } from "../cfb/reader"
import type { Slicing } from "../slicing"
import { decodeCodepage } from "../text/codepage"
import { XmlError } from "../xml/errors"
import type { ContentTypes } from "./contentTypes"
import { OpcError, ZipError } from "./errors"
import { bytesSource } from "./io"
import type { OpcPackage } from "./package"
import { parseRelationships } from "./relationships"
import { ZipArchive } from "./zipReader"

// The file inside an embedded object part (the part a w:objectEmbed, o:OLEObject, x:oleObject or p:oleObj relationship
// targets, ECMA-376 Part 1 §19.3.2.4), handed out only as bytes to save or to open read-only, never run.
// An embedded package part (embeddings/*.xlsx, *.docx) is the file itself. A compound file is the object's OLE storage
// ([MS-OLEDS]): a document storage (Word, Excel, PowerPoint, Visio binary) is the file itself, a "Package" stream holds an
// OOXML package, a "CONTENTS" stream an Acrobat PDF, and an "\u0001Ole10Native" stream of a Package object an attached
// file with the name it had. Linked objects are not parts of the package and never reach here.

export interface EmbeddedFile {
	// A bare file name: never a path, no control or reserved characters.
	readonly name: string
	// A view of the part's bytes where the file lies in one run.
	readonly bytes: Uint8Array
	// Whether opening the file outside a viewer could run code (by its extension).
	readonly executable: boolean
}

const OLE10_NATIVE = "\u0001Ole10Native"
const COMP_OBJ = "\u0001CompObj"
// [MS-OLEDS] §2.3.6 ObjectHeader FormatID of an embedded object's native data (OLE 1.0 Package).
const PACKAGE_TYPE = 2
// The Package object's link marker: the file was linked, not embedded, and holds no data.
const PACKAGE_EMBEDDED = 3
const MAX_NAME = 255
// Characters Windows refuses in a file name.
const RESERVED = '<>:"|?*'
const FALLBACK_NAME = "Embedded object"

// ProgIDs whose "Package" stream holds an OOXML package, by the extension the package is saved under.
const PACKAGE_PROG_IDS: ReadonlyMap<string, string> = new Map([
	["excel.sheet.12", "xlsx"],
	["excel.sheetmacroenabled.12", "xlsm"],
	["excel.sheetbinarymacroenabled.12", "xlsb"],
	["excel.chart.8", "xlsx"],
	["word.document.12", "docx"],
	["word.documentmacroenabled.12", "docm"],
	["powerpoint.show.12", "pptx"],
	["powerpoint.showmacroenabled.12", "pptm"],
	["powerpoint.slide.12", "pptx"],
	["powerpoint.slidemacroenabled.12", "pptm"]
])

// Root streams of a binary document storage, by the extension the storage is saved under.
const DOCUMENT_STREAMS: readonly (readonly [string, string])[] = [
	["WordDocument", "doc"],
	["Workbook", "xls"],
	["Book", "xls"],
	["PowerPoint Document", "ppt"],
	["VisioDocument", "vsd"]
]

const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04] as const
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46] as const

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
	return bytes.length >= signature.length && signature.every((byte, k) => bytes[k] === byte)
}

function stemOf(name: string): string {
	const dot = name.lastIndexOf(".")

	return dot > 0 ? name.slice(0, dot) : name
}

const utf8 = new TextEncoder()

function utf8Length(text: string): number {
	let length = 0

	for (const char of text) {
		const code = char.codePointAt(0) ?? 0

		length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
	}

	return length
}

// The longest prefix of whole code points that fits in `max` UTF-8 bytes.
function cutUtf8(text: string, max: number): string {
	if (max <= 0) return ""

	const { read } = utf8.encodeInto(text, new Uint8Array(max))

	return text.slice(0, read)
}

const SPACE = /\s/u

function trimmable(char: string | undefined): boolean {
	return char === "." || (char !== undefined && SPACE.test(char))
}

// Index scans: an end-anchored regex retries from every start of a long dot or space run, quadratic in its length.
// Every \s character is one UTF-16 unit, so a unit-wise scan never splits a pair it keeps.
function trimEnds(name: string): string {
	let start = 0
	let end = name.length

	while (start < end && trimmable(name[start])) start++
	while (end > start && trimmable(name[end - 1])) end--

	return name.slice(start, end)
}

// Format characters (bidi overrides and isolates, zero-width and invisible characters) that make a name display
// differently from what it is; the joiners U+200C and U+200D are kept, scripts and emoji need them.
const FORMAT = /(?![‌‍])\p{Cf}/u
// Device names Windows reserves with any extension.
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?=\s*(?:\.|$))/iu

// The last segment of a stored name or path (either separator), with control, format and reserved characters replaced,
// leading and trailing dots and whitespace dropped, a Windows device name suffixed, and at most NAME_MAX UTF-8 bytes;
// "" when nothing usable is left.
export function embeddedFileName(stored: string): string {
	const base = stored.slice(Math.max(stored.lastIndexOf("/"), stored.lastIndexOf("\\")) + 1)
	let replaced = ""

	for (const char of base) {
		const code = char.charCodeAt(0)

		replaced += code < 0x20 || (code >= 0x7f && code <= 0x9f) || RESERVED.includes(char) || FORMAT.test(char) ? "_" : char
	}

	const clean = trimEnds(replaced)

	if (clean === "" || /^_+$/u.test(clean)) return ""

	const fitted = fitName(clean, MAX_NAME)

	// Checked after the cut, which can shorten a stem to a device name; the suffix needs one byte of the cap.
	if (!DEVICE.test(fitted)) return fitted

	const spared = fitName(clean, MAX_NAME - 1)
	const device = DEVICE.exec(spared)

	return device === null ? spared : `${device[0]}_${spared.slice(device[0].length)}`
}

// At most `max` UTF-8 bytes of a clean name, keeping its extension when a stem still fits beside it.
function fitName(clean: string, max: number): string {
	if (utf8Length(clean) <= max) return clean

	const stem = stemOf(clean)
	const ext = clean.slice(stem.length)
	const kept = ext === "" ? "" : trimEnds(cutUtf8(stem, max - utf8Length(ext)))

	// An extension too long to leave room for a stem is cut with the rest of the name.
	return kept === "" ? trimEnds(cutUtf8(clean, max)) : kept + ext
}

function file(name: string, bytes: Uint8Array, stored: readonly string[] = []): EmbeddedFile {
	return {
		name,
		bytes,
		executable:
			isExecutableName(name) ||
			stored.some(raw => raw !== "" && isExecutableName(raw.slice(Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\")) + 1)))
	}
}

class Cursor {
	at = 0
	private readonly bytes: Uint8Array
	private readonly view: DataView

	constructor(bytes: Uint8Array) {
		this.bytes = bytes
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	}

	get left(): number {
		return this.bytes.length - this.at
	}

	u16(): number | undefined {
		if (this.left < 2) return undefined

		const value = this.view.getUint16(this.at, true)

		this.at += 2

		return value
	}

	u32(): number | undefined {
		if (this.left < 4) return undefined

		const value = this.view.getUint32(this.at, true)

		this.at += 4

		return value
	}

	take(length: number): Uint8Array | undefined {
		if (length < 0 || length > this.left) return undefined

		const out = this.bytes.subarray(this.at, this.at + length)

		this.at += length

		return out
	}

	// A NUL-terminated ANSI string (the NUL consumed).
	cString(): string | undefined {
		const end = this.bytes.indexOf(0, this.at)

		if (end < 0) return undefined

		const out = ansi(this.bytes.subarray(this.at, end))

		this.at = end + 1

		return out
	}

	// A length-prefixed ANSI string whose length counts its NUL.
	ansiString(): string | undefined {
		const length = this.u32()
		const bytes = length === undefined ? undefined : this.take(length)

		return bytes === undefined ? undefined : ansi(beforeNul(bytes, 1))
	}

	// A length-prefixed UTF-16LE string whose length counts code units.
	unicodeString(): string | undefined {
		const length = this.u32()
		const bytes = length === undefined || length > this.left / 2 ? undefined : this.take(length * 2)

		return bytes === undefined ? undefined : utf16le(beforeNul(bytes, 2))
	}
}

// The bytes up to the first NUL character of `width` bytes.
function beforeNul(bytes: Uint8Array, width: 1 | 2): Uint8Array {
	for (let k = 0; k + width <= bytes.length; k += width) {
		if (bytes[k] === 0 && (width === 1 || bytes[k + 1] === 0)) return bytes.subarray(0, k)
	}

	return bytes
}

function ansi(bytes: Uint8Array): string {
	return decodeCodepage(bytes, 0, bytes.length, 1252)
}

function utf16le(bytes: Uint8Array): string {
	const units = bytes.length >> 1
	let out = ""

	for (let k = 0; k < units; k += 4096) {
		const chunk = new Uint16Array(Math.min(units, k + 4096) - k)

		for (let j = 0; j < chunk.length; j++) chunk[j] = (bytes[(k + j) * 2] as number) | ((bytes[(k + j) * 2 + 1] as number) << 8)

		out += String.fromCharCode(...chunk)
	}

	return out
}

// [MS-OLEDS] §2.3.8 CompObjStream: the ProgID is its third string (after the user type and the clipboard format).
function compObjProgId(bytes: Uint8Array): string | undefined {
	const cursor = new Cursor(bytes)

	if (cursor.take(28) === undefined || cursor.ansiString() === undefined) return undefined

	const marker = cursor.u32()

	if (marker === undefined) return undefined
	if (marker === 0xffffffff || marker === 0xfffffffe) {
		if (cursor.u32() === undefined) return undefined
	} else if (marker !== 0 && cursor.take(marker) === undefined) {
		return undefined
	}

	const progId = cursor.ansiString()

	return progId === "" ? undefined : progId
}

// The Package object's native data: the attached file's label, source path, temp path and bytes, then optionally the
// same three names again as UTF-16. Every name is a stored path from the sender's machine: only its last segment is used.
function packageFile(native: Uint8Array): EmbeddedFile | undefined {
	const outer = new Cursor(native)
	const total = outer.u32()

	if (total === undefined) return undefined

	const cursor = new Cursor(native.subarray(4, 4 + Math.min(total, outer.left)))

	if (cursor.u16() !== PACKAGE_TYPE) return undefined

	const label = cursor.cString()
	const path = cursor.cString()

	if (label === undefined || path === undefined) return undefined

	cursor.u16()

	if (cursor.u16() !== PACKAGE_EMBEDDED) return undefined

	const temp = cursor.ansiString()
	const size = cursor.u32()
	const data = size === undefined ? undefined : cursor.take(size)

	if (temp === undefined || data === undefined) return undefined

	// The UTF-16 names follow the data only when the writer added them, and may be cut short.
	const unicodeTemp = cursor.unicodeString()
	const unicodeLabel = unicodeTemp === undefined ? undefined : cursor.unicodeString()
	const unicodePath = unicodeLabel === undefined ? undefined : cursor.unicodeString()
	const stored = [unicodePath, unicodeLabel, path, label, unicodeTemp, temp].filter(name => name !== undefined)
	let name = FALLBACK_NAME

	for (const raw of stored) {
		const candidate = embeddedFileName(raw)

		if (candidate !== "") {
			name = candidate

			break
		}
	}

	return file(name, data, stored)
}

async function zipExtension(bytes: Uint8Array): Promise<string> {
	let archive: ZipArchive

	try {
		archive = await ZipArchive.open(bytesSource(bytes))
	} catch (error) {
		if (error instanceof ZipError) return "zip"

		throw error
	}

	const macros = (folder: string) => archive.get(`${folder}/vbaProject.bin`) !== undefined

	if (archive.get("word/document.xml") !== undefined) return macros("word") ? "docm" : "docx"
	if (archive.get("xl/workbook.xml") !== undefined) return macros("xl") ? "xlsm" : "xlsx"
	if (archive.get("xl/workbook.bin") !== undefined) return "xlsb"
	if (archive.get("ppt/presentation.xml") !== undefined) return macros("ppt") ? "pptm" : "pptx"

	return "zip"
}

async function storageFile(cfb: CfbFile, bytes: Uint8Array, stem: string, progId: string | undefined): Promise<EmbeddedFile | undefined> {
	const stream = (name: string): CfbEntry | undefined => {
		const entry = cfb.entry([name])

		return entry?.kind === "stream" ? entry : undefined
	}
	const compObj = stream(COMP_OBJ)
	const given = progId?.trim()
	const id = (given !== undefined && given !== "" ? given : compObj === undefined ? undefined : compObjProgId(await cfb.read(compObj)))
		?.trim()
		.toLowerCase()
	const native = stream(OLE10_NATIVE)

	if (native !== undefined && (id === undefined || id.startsWith("package"))) {
		const found = packageFile(await cfb.read(native))

		if (found !== undefined || id !== undefined) return found
	}

	const packaged = stream("Package")

	if (packaged !== undefined) {
		const zip = await cfb.read(packaged)

		if (startsWith(zip, ZIP_SIGNATURE)) {
			// The parts tell macro content apart, which the ProgID does not; the ProgID names only what they leave a bare zip.
			const parts = await zipExtension(zip)
			const extension = parts === "zip" && id !== undefined ? (PACKAGE_PROG_IDS.get(id) ?? parts) : parts

			return file(`${stem}.${extension}`, zip)
		}
	}

	const contents = stream("CONTENTS")

	if (contents !== undefined) {
		const pdf = await cfb.read(contents)

		if (startsWith(pdf, PDF_SIGNATURE)) return file(`${stem}.pdf`, pdf)
	}

	for (const [name, extension] of DOCUMENT_STREAMS) {
		if (stream(name) !== undefined) return file(`${stem}.${extension}`, bytes)
	}

	return undefined
}

// The file an embedded object part holds, or undefined when it holds none Filen can hand out (an OLE 1.0 object's
// native data, a linked Package, an object whose data only its server application reads). `partName` names the part
// ("/word/embeddings/oleObject1.bin"); `progId` is the ProgID the referencing shape gives, when it gives one.
export async function embeddedFile(partName: string, bytes: Uint8Array, progId?: string): Promise<EmbeddedFile | undefined> {
	const partFile = embeddedFileName(partName)
	const stem = stemOf(partFile) || FALLBACK_NAME

	if (startsWith(bytes, ZIP_SIGNATURE)) {
		const extension = partFile.includes(".") && !partFile.toLowerCase().endsWith(".bin") ? undefined : await zipExtension(bytes)

		return file(extension === undefined ? partFile : `${stem}.${extension}`, bytes)
	}

	if (startsWith(bytes, PDF_SIGNATURE)) return file(`${stem}.pdf`, bytes)
	if (!isCompoundFile(bytes)) return undefined

	try {
		return await storageFile(await CfbFile.open(bytesSource(bytes)), bytes, stem, progId)
	} catch (error) {
		// A damaged storage holds nothing to hand out.
		if (error instanceof CfbError || error instanceof ZipError) return undefined

		throw error
	}
}

const OBJECT_RELATIONSHIPS: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject",
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships/package",
	"http://purl.oclc.org/ooxml/officeDocument/relationships/oleObject",
	"http://purl.oclc.org/ooxml/officeDocument/relationships/package"
])
// A chart's embedded workbook is its data source (c:externalData), not an object of the document.
const CHART_TYPE = /chart(?:ex)?\+xml$/iu
const RELS_DIRECTORY = "_rels/"
const RELS_SUFFIX = ".rels"

// The source part of a relationships part ("word/_rels/document.xml.rels" → "word/document.xml"); undefined for any
// other part and for the package's own relationships.
function relationshipsSource(name: string): string | undefined {
	const slash = name.lastIndexOf("/")
	const directory = name.slice(0, slash + 1)
	const file = name.slice(slash + 1)

	if (!file.endsWith(RELS_SUFFIX) || file.length === RELS_SUFFIX.length) return undefined
	if (directory !== RELS_DIRECTORY && !directory.endsWith(`/${RELS_DIRECTORY}`)) return undefined

	return directory.slice(0, -RELS_DIRECTORY.length) + file.slice(0, -RELS_SUFFIX.length)
}

export interface EmbeddedObject {
	// The embedded object part, read again (OpcPackage.read) and handed to embeddedFile to take the file out.
	readonly part: string
	readonly name: string
	readonly executable: boolean
}

// The embedded objects of an OOXML package (docx, xlsx, pptx): every internal oleObject or package relationship
// target outside charts, in the order the relationships parts list them, each part once, with the file it holds; parts that hold none, and damaged
// relationships or parts, are left out. One part is inflated at a time and none is kept.
export async function embeddedObjects(pkg: OpcPackage, slicing?: Slicing): Promise<EmbeddedObject[]> {
	let types: ContentTypes | undefined

	try {
		types = await pkg.contentTypes()
	} catch (error) {
		if (!(error instanceof OpcError || error instanceof ZipError || error instanceof XmlError)) throw error
	}

	const parts = new Set<string>()

	for (const entry of [...pkg.entries()]) {
		const source = relationshipsSource(entry.name)

		if (source === undefined || CHART_TYPE.test(types?.typeOf(source) ?? "")) continue

		try {
			for (const relationship of parseRelationships(await pkg.read(entry.name, slicing), source).all) {
				const part = relationship.partName

				if (part === undefined || !OBJECT_RELATIONSHIPS.has(relationship.type)) continue

				const target = pkg.entry(part)

				if (target !== undefined) parts.add(target.name)
			}
		} catch (error) {
			if (!(error instanceof OpcError || error instanceof ZipError || error instanceof XmlError)) throw error
		}
	}

	const out: EmbeddedObject[] = []

	for (const part of parts) {
		try {
			const found = await embeddedFile(part, await pkg.read(part, slicing))

			if (found !== undefined) out.push({ part, name: found.name, executable: found.executable })
		} catch (error) {
			if (!(error instanceof OpcError || error instanceof ZipError)) throw error
		}
	}

	return out
}
