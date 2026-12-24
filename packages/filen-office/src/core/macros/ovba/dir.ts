import { upperName } from "../../cfb/reader"
import { decodeCodepage } from "../../text/codepage"
import { MACRO_PARSE_LIMITS, MACRO_PROJECT_LIMITS } from "../limits"
import { OvbaError } from "./decompress"

// The decompressed `dir` stream ([MS-OVBA] §2.3.4.2). Every byte is attacker
// data, so the reader is strict and fails closed:
//
// - records are read in the order the spec gives, as (id u16, size u32, payload); an id the spec does not define
//   at all, or a known id in a place the spec does not allow (COMPATVERSION 0x4A anywhere but right after
//   SYSKIND, a module record among the references, two terminators), is corrupt: nothing is skipped;
// - every size is checked against the bytes left, fixed-size records must declare their exact size, and the inner
//   fields of a reference must add up to the record's size;
// - the declared module count is capped (MACRO_PROJECT_LIMITS.modules), and so is the number of records read
//   (MACRO_PROJECT_LIMITS.dirRecords), before any work proportional to them;
// - names are decoded from their Unicode variant when there is one, otherwise with PROJECTCODEPAGE; a module
//   name or stream name may not be empty, longer than MACRO_PARSE_LIMITS.identifierChars, or (a stream name)
//   hold a character a compound-file name cannot (it becomes a path under VBA/);
// - PROJECTCODEPAGE must be a Windows ANSI or Mac code page, the only ones a VBA project is written in: any other
//   (Symbol 42 turns every byte into a private-use glyph, ISO-2022 escapes swallow the text after them) could
//   hide the source from the reviewer, so the project is corrupt;
// - two modules may not share a name or a stream name (names compare case-insensitively, as in VBA; stream names
//   upper-cased unit by unit, as the compound file looks them up, so "s" and "\u017f" are one stream);
// - nothing may follow the dir terminator.

export type OvbaReferenceKind = "registered" | "project" | "control"

export interface OvbaReference {
	readonly kind: OvbaReferenceKind
	// REFERENCENAME, Unicode variant preferred; undefined when the reference has no name record.
	readonly name: string | undefined
	// REGISTERED: Libid; PROJECT: LibidAbsolute; CONTROL: LibidTwiddled.
	readonly libid: string
}

export interface OvbaDirModule {
	readonly name: string
	readonly streamName: string
	readonly docString: string
	// MODULEOFFSET: where the compressed source starts in the module stream.
	readonly textOffset: number
	readonly helpContext: number
	// MODULETYPE: 0x21 procedural (a standard module), 0x22 a document, class or designer module.
	readonly procedural: boolean
	readonly readOnly: boolean
	// MODULEPRIVATE.
	readonly private: boolean
}

export interface OvbaDir {
	readonly sysKind: number
	// PROJECTCOMPATVERSION, present in projects saved by current Office versions.
	readonly compatVersion: number | undefined
	readonly lcid: number
	readonly lcidInvoke: number
	readonly codepage: number
	readonly name: string
	readonly docString: string
	readonly helpFile: string
	readonly helpContext: number
	readonly libFlags: number
	readonly versionMajor: number
	readonly versionMinor: number
	readonly constants: string
	readonly references: readonly OvbaReference[]
	readonly modules: readonly OvbaDirModule[]
}

// Record ids ([MS-OVBA] §2.3.4.2), every one the reader accepts somewhere.
export const DIR_RECORD = Object.freeze({
	sysKind: 0x01,
	lcid: 0x02,
	codepage: 0x03,
	name: 0x04,
	docString: 0x05,
	helpFile: 0x06,
	helpContext: 0x07,
	libFlags: 0x08,
	version: 0x09,
	constants: 0x0c,
	referenceRegistered: 0x0d,
	referenceProject: 0x0e,
	modules: 0x0f,
	terminator: 0x10,
	cookie: 0x13,
	lcidInvoke: 0x14,
	referenceName: 0x16,
	moduleName: 0x19,
	moduleStreamName: 0x1a,
	moduleDocString: 0x1c,
	moduleHelpContext: 0x1e,
	moduleProcedural: 0x21,
	moduleNonProcedural: 0x22,
	moduleReadOnly: 0x25,
	modulePrivate: 0x28,
	moduleTerminator: 0x2b,
	moduleCookie: 0x2c,
	referenceControl: 0x2f,
	// Reserved3 of REFERENCECONTROL: the id of its extended part.
	referenceControlExtended: 0x30,
	moduleOffset: 0x31,
	moduleStreamNameUnicode: 0x32,
	referenceOriginal: 0x33,
	constantsUnicode: 0x3c,
	helpFile2: 0x3d,
	referenceNameUnicode: 0x3e,
	docStringUnicode: 0x40,
	moduleNameUnicode: 0x47,
	moduleDocStringUnicode: 0x48,
	compatVersion: 0x4a
})

const KNOWN_IDS: ReadonlySet<number> = new Set(Object.values(DIR_RECORD))

const HEADER_BYTES = 6
// A name's longest encoding: two bytes per character (a DBCS code page or UTF-16).
const NAME_BYTES = MACRO_PARSE_LIMITS.identifierChars * 2

function hex(id: number): string {
	return `0x${id.toString(16).toUpperCase().padStart(2, "0")}`
}

// UTF-16LE code units to a string, in chunks so a long run never exceeds the argument limit.
export function decodeUtf16le(bytes: Uint8Array, start: number, end: number): string {
	let out = ""

	for (let at = start; at + 1 < end; at += 8192) {
		const stop = Math.min(end, at + 8192)
		const units = new Array<number>((stop - at) >> 1)

		for (let i = 0; i < units.length; i++) {
			units[i] = bytes[at + 2 * i]! | (bytes[at + 2 * i + 1]! << 8)
		}

		out += String.fromCharCode(...units)
	}

	return out
}

class DirReader {
	readonly #data: Uint8Array
	#pos = 0
	#records = 0
	codepage = 1252

	constructor(data: Uint8Array) {
		this.#data = data
	}

	get atEnd(): boolean {
		return this.#pos >= this.#data.length
	}

	u16(at: number): number {
		return this.#data[at]! | (this.#data[at + 1]! << 8)
	}

	u32(at: number): number {
		return (this.#data[at]! | (this.#data[at + 1]! << 8) | (this.#data[at + 2]! << 16) | (this.#data[at + 3]! << 24)) >>> 0
	}

	// The id of the next record, without reading it; undefined at the end of the stream.
	peek(): number | undefined {
		return this.#pos + 2 <= this.#data.length ? this.u16(this.#pos) : undefined
	}

	// Reads the next record header, which must have the given id (one of several), and returns its id, the start of
	// its payload and its declared size. The payload is not consumed.
	#header(expected: readonly number[], what: string): { id: number; at: number; size: number } {
		if (++this.#records > MACRO_PROJECT_LIMITS.dirRecords) {
			throw new OvbaError("limit", "The macro project's dir stream has more records than the limit")
		}

		if (this.#pos + HEADER_BYTES > this.#data.length) {
			throw new OvbaError("corrupt", `The dir stream ends before ${what}`)
		}

		const id = this.u16(this.#pos)

		if (!expected.includes(id)) {
			throw new OvbaError(
				"corrupt",
				KNOWN_IDS.has(id)
					? `The dir stream has record ${hex(id)} where ${what} belongs`
					: `The dir stream has an unknown record ${hex(id)}`
			)
		}

		const size = this.u32(this.#pos + 2)

		this.#pos += HEADER_BYTES

		return { id, at: this.#pos, size }
	}

	// A record of any size; returns its payload and moves past it.
	record(expected: number | readonly number[], what: string): { id: number; payload: Uint8Array } {
		const { id, at, size } = this.#header(typeof expected === "number" ? [expected] : expected, what)

		if (size > this.#data.length - at) {
			throw new OvbaError("corrupt", `The dir stream's ${what} record is larger than the stream`)
		}

		this.#pos = at + size

		return { id, payload: this.#data.subarray(at, at + size) }
	}

	// A record whose size the spec fixes.
	fixed(expected: number | readonly number[], size: number, what: string): { id: number; payload: Uint8Array } {
		const record = this.record(expected, what)

		if (record.payload.length !== size) {
			throw new OvbaError("corrupt", `The dir stream's ${what} record has the wrong size`)
		}

		return record
	}

	// PROJECTVERSION ([MS-OVBA] §2.3.4.2.1.11): its size field is a reserved 4, followed by 6 bytes of payload.
	version(): { major: number; minor: number } {
		const { at, size } = this.#header([DIR_RECORD.version], "the project version")

		if (size !== 4 || at + 6 > this.#data.length) {
			throw new OvbaError("corrupt", "The dir stream's project version record is malformed")
		}

		this.#pos = at + 6

		return { major: this.u32(at), minor: this.u16(at + 4) }
	}

	text(payload: Uint8Array): string {
		return decodeCodepage(payload, 0, payload.length, this.codepage)
	}
}

function u32Of(payload: Uint8Array, at = 0): number {
	return (payload[at]! | (payload[at + 1]! << 8) | (payload[at + 2]! << 16) | (payload[at + 3]! << 24)) >>> 0
}

function u16Of(payload: Uint8Array, at = 0): number {
	return payload[at]! | (payload[at + 1]! << 8)
}

function unicode(payload: Uint8Array, what: string): string {
	if (payload.length % 2 !== 0) {
		throw new OvbaError("corrupt", `The dir stream's ${what} has an odd number of bytes`)
	}

	return decodeUtf16le(payload, 0, payload.length)
}

// A string record followed by its Unicode twin (DOCSTRING/0x40, CONSTANTS/0x3C, the reference
// name and the module stream name and doc string). The Unicode text wins. The spec requires the twin, but
// projects saved by older VBA versions leave it out (a reference name without 0x3E, for example), so it is read
// only when it comes next; any other record there still has to be the next one in order.
function pairedText(reader: DirReader, id: number, unicodeId: number, what: string, maxBytes?: number): string {
	const mbcs = reader.record(id, what).payload
	const wide = reader.peek() === unicodeId ? reader.record(unicodeId, `${what} (Unicode)`).payload : new Uint8Array(0)

	if (maxBytes !== undefined && (mbcs.length > maxBytes || wide.length > maxBytes)) {
		throw new OvbaError("limit", `The dir stream's ${what} is longer than the limit`)
	}

	const text = unicode(wide, what)

	return text.length > 0 || mbcs.length === 0 ? text : reader.text(mbcs)
}

function checkName(name: string, what: string): void {
	if (name.length === 0) {
		throw new OvbaError("corrupt", `The dir stream has an empty ${what}`)
	}

	if (name.length > MACRO_PARSE_LIMITS.identifierChars) {
		throw new OvbaError("limit", `The dir stream has a ${what} longer than the limit`)
	}
}

// Characters a compound-file entry name cannot hold ([MS-CFB] §2.6.1), and NUL.
function badStreamName(name: string): boolean {
	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i)

		if (code === 0 || code === 0x2f || code === 0x5c || code === 0x3a || code === 0x21) {
			return true
		}
	}

	return false
}

// Splits a reference's payload into length-prefixed fields; the fields must use the payload exactly.
class Fields {
	readonly #payload: Uint8Array
	#pos = 0

	constructor(payload: Uint8Array) {
		this.#payload = payload
	}

	bytes(what: string): Uint8Array {
		if (this.#pos + 4 > this.#payload.length) {
			throw new OvbaError("corrupt", `The dir stream's ${what} is cut short`)
		}

		const size = u32Of(this.#payload, this.#pos)

		this.#pos += 4

		if (size > this.#payload.length - this.#pos) {
			throw new OvbaError("corrupt", `The dir stream's ${what} is larger than its record`)
		}

		const out = this.#payload.subarray(this.#pos, this.#pos + size)

		this.#pos += size

		return out
	}

	skip(count: number, what: string): void {
		if (this.#pos + count > this.#payload.length) {
			throw new OvbaError("corrupt", `The dir stream's ${what} is cut short`)
		}

		this.#pos += count
	}

	end(what: string): void {
		if (this.#pos !== this.#payload.length) {
			throw new OvbaError("corrupt", `The dir stream's ${what} record has the wrong size`)
		}
	}
}

function readReferences(reader: DirReader): OvbaReference[] {
	const references: OvbaReference[] = []

	while (reader.peek() !== DIR_RECORD.modules) {
		let name: string | undefined

		if (reader.peek() === DIR_RECORD.referenceName) {
			name = pairedText(reader, DIR_RECORD.referenceName, DIR_RECORD.referenceNameUnicode, "reference name")
		}

		const { id, payload } = reader.record(
			[DIR_RECORD.referenceRegistered, DIR_RECORD.referenceProject, DIR_RECORD.referenceControl, DIR_RECORD.referenceOriginal],
			"a reference"
		)

		if (id === DIR_RECORD.referenceRegistered) {
			const fields = new Fields(payload)
			const libid = reader.text(fields.bytes("registered reference"))

			fields.skip(6, "registered reference")
			fields.end("registered reference")
			references.push({ kind: "registered", name, libid })

			continue
		}

		if (id === DIR_RECORD.referenceProject) {
			const fields = new Fields(payload)
			const libid = reader.text(fields.bytes("project reference"))

			fields.bytes("project reference")
			fields.skip(6, "project reference")
			fields.end("project reference")
			references.push({ kind: "project", name, libid })

			continue
		}

		// REFERENCEORIGINAL is always followed by its REFERENCECONTROL.
		const control =
			id === DIR_RECORD.referenceOriginal ? reader.record(DIR_RECORD.referenceControl, "a control reference").payload : payload
		const twiddled = new Fields(control)
		const libid = reader.text(twiddled.bytes("control reference"))

		twiddled.skip(6, "control reference")
		twiddled.end("control reference")

		// NameRecordExtended is optional.
		if (reader.peek() === DIR_RECORD.referenceName) {
			pairedText(reader, DIR_RECORD.referenceName, DIR_RECORD.referenceNameUnicode, "reference name")
		}

		const extended = new Fields(reader.record(DIR_RECORD.referenceControlExtended, "a control reference's extended part").payload)

		extended.bytes("control reference")
		// Reserved4, Reserved5, OriginalTypeLib and Cookie.
		extended.skip(4 + 2 + 16 + 4, "control reference")
		extended.end("control reference")
		references.push({ kind: "control", name, libid })
	}

	return references
}

function readModule(reader: DirReader): OvbaDirModule {
	const mbcsName = reader.record(DIR_RECORD.moduleName, "a module name").payload

	if (mbcsName.length > NAME_BYTES) {
		throw new OvbaError("limit", "The dir stream has a module name longer than the limit")
	}

	let name = reader.text(mbcsName)

	if (reader.peek() === DIR_RECORD.moduleNameUnicode) {
		const wide = reader.record(DIR_RECORD.moduleNameUnicode, "a module name (Unicode)").payload

		if (wide.length > NAME_BYTES) {
			throw new OvbaError("limit", "The dir stream has a module name longer than the limit")
		}

		const decoded = unicode(wide, "module name")

		if (decoded.length > 0) {
			name = decoded
		}
	}

	checkName(name, "module name")

	const streamName = pairedText(reader, DIR_RECORD.moduleStreamName, DIR_RECORD.moduleStreamNameUnicode, "module stream name", NAME_BYTES)

	checkName(streamName, "module stream name")

	if (badStreamName(streamName)) {
		throw new OvbaError("corrupt", "The dir stream has a module stream name that is not a valid stream name")
	}

	const docString = pairedText(reader, DIR_RECORD.moduleDocString, DIR_RECORD.moduleDocStringUnicode, "module doc string")
	const textOffset = u32Of(reader.fixed(DIR_RECORD.moduleOffset, 4, "a module offset").payload)
	const helpContext = u32Of(reader.fixed(DIR_RECORD.moduleHelpContext, 4, "a module help context").payload)

	reader.fixed(DIR_RECORD.moduleCookie, 2, "a module cookie")

	const procedural =
		reader.fixed([DIR_RECORD.moduleProcedural, DIR_RECORD.moduleNonProcedural], 0, "a module type").id === DIR_RECORD.moduleProcedural
	let readOnly = false
	let isPrivate = false

	if (reader.peek() === DIR_RECORD.moduleReadOnly) {
		reader.fixed(DIR_RECORD.moduleReadOnly, 0, "a module read-only flag")
		readOnly = true
	}

	if (reader.peek() === DIR_RECORD.modulePrivate) {
		reader.fixed(DIR_RECORD.modulePrivate, 0, "a module private flag")
		isPrivate = true
	}

	reader.fixed(DIR_RECORD.moduleTerminator, 0, "a module terminator")

	return { name, streamName, docString, textOffset, helpContext, procedural, readOnly, private: isPrivate }
}

// Code pages a VBA project is written in: Windows ANSI and the Mac code pages Mac Office uses.
const PROJECT_CODEPAGES: ReadonlySet<number> = new Set([
	874, 932, 936, 949, 950, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258, 1361, 10000, 10001, 10002, 10003, 10004, 10005, 10006,
	10007, 10008, 10010, 10017, 10021, 10029, 10079, 10081, 10082
])

// Parses a decompressed dir stream. Throws OvbaError: "limit" for an exceeded cap, "corrupt" for anything else.
export function parseDir(data: Uint8Array): OvbaDir {
	if (data.length > MACRO_PROJECT_LIMITS.decompressedPerStream) {
		throw new OvbaError("limit", "A macro stream decompresses to more than the limit")
	}

	const reader = new DirReader(data)
	const sysKind = u32Of(reader.fixed(DIR_RECORD.sysKind, 4, "the system kind").payload)
	let compatVersion: number | undefined

	// COMPATVERSION is optional and belongs only here, right after SYSKIND.
	if (reader.peek() === DIR_RECORD.compatVersion) {
		compatVersion = u32Of(reader.fixed(DIR_RECORD.compatVersion, 4, "the compatibility version").payload)
	}

	const lcid = u32Of(reader.fixed(DIR_RECORD.lcid, 4, "the project LCID").payload)
	const lcidInvoke = u32Of(reader.fixed(DIR_RECORD.lcidInvoke, 4, "the project invoke LCID").payload)
	const codepage = u16Of(reader.fixed(DIR_RECORD.codepage, 2, "the project code page").payload)

	if (!PROJECT_CODEPAGES.has(codepage)) {
		throw new OvbaError("corrupt", `The dir stream declares code page ${codepage}, which a VBA project does not use`)
	}

	reader.codepage = codepage

	const nameBytes = reader.record(DIR_RECORD.name, "the project name").payload

	if (nameBytes.length > NAME_BYTES) {
		throw new OvbaError("limit", "The dir stream has a project name longer than the limit")
	}

	const name = reader.text(nameBytes)

	checkName(name, "project name")

	const docString = pairedText(reader, DIR_RECORD.docString, DIR_RECORD.docStringUnicode, "project doc string")
	const helpFile = reader.text(reader.record(DIR_RECORD.helpFile, "project help file").payload)

	// HelpFile2 repeats the MBCS bytes of HelpFile1 ([MS-OVBA] §2.3.4.2.1.8): it is no Unicode twin and adds nothing.
	if (reader.peek() === DIR_RECORD.helpFile2) {
		reader.record(DIR_RECORD.helpFile2, "project help file (repeated)")
	}

	const helpContext = u32Of(reader.fixed(DIR_RECORD.helpContext, 4, "the project help context").payload)
	const libFlags = u32Of(reader.fixed(DIR_RECORD.libFlags, 4, "the project library flags").payload)
	const version = reader.version()
	const constants = pairedText(reader, DIR_RECORD.constants, DIR_RECORD.constantsUnicode, "project constants")
	const references = readReferences(reader)
	const count = u16Of(reader.fixed(DIR_RECORD.modules, 2, "the module count").payload)

	// The declared count is checked before any module is read.
	if (count > MACRO_PROJECT_LIMITS.modules) {
		throw new OvbaError("limit", "The macro project has more modules than the limit")
	}

	reader.fixed(DIR_RECORD.cookie, 2, "the project cookie")

	const modules: OvbaDirModule[] = []
	const names = new Set<string>()
	const streams = new Set<string>()

	for (let i = 0; i < count; i++) {
		const module = readModule(reader)
		const nameKey = module.name.toLowerCase()
		const streamKey = upperName(module.streamName)

		if (names.has(nameKey) || streams.has(streamKey)) {
			throw new OvbaError("corrupt", "Two modules of the macro project share a name or a stream")
		}

		names.add(nameKey)
		streams.add(streamKey)
		modules.push(module)
	}

	reader.fixed(DIR_RECORD.terminator, 0, "the end of the dir stream")

	if (!reader.atEnd) {
		throw new OvbaError("corrupt", "The dir stream has data after its end")
	}

	return {
		sysKind,
		compatVersion,
		lcid,
		lcidInvoke,
		codepage,
		name,
		docString,
		helpFile,
		helpContext,
		libFlags,
		versionMajor: version.major,
		versionMinor: version.minor,
		constants,
		references,
		modules
	}
}
