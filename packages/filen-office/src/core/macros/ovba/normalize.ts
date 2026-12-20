import { compareNames, upperName } from "../../cfb/reader"
import { decodeCodepage } from "../../text/codepage"
import { MACRO_PROJECT_LIMITS } from "../limits"
import type { MacroSource } from "../types"
import { OvbaDecompressBudget, OvbaError, decompressContainer } from "./decompress"
import { DIR_RECORD } from "./dir"
import { OVBA_PATHS, type OvbaProject } from "./modules"

// The byte strings a VBA project signature covers ([MS-OVBA] §2.4.2):
//
// - Content Normalized Data ([MS-OVBA] §2.4.2.1): the legacy signature's digest input (MD5) and the first half of the agile
//   one's;
// - Forms Normalized Data ([MS-OVBA] §2.4.2.2): the designer storages, the second half of the agile digest input;
// - V3 Content Normalized Data ([MS-OVBA] §2.4.2.5) and Project Normalized Data ([MS-OVBA] §2.4.2.6): the V3 digest input, in that
//   order ([MS-OVBA] §2.4.2.7).
//
// Every algorithm is the spec's pseudocode applied literally, quirks included, because Office hashes exactly that:
// a registered reference contributes the single byte 0x7B to Content Normalized Data, a project reference only the
// bytes before the first zero of its fields (in practice the low byte of SizeOfLibidAbsolute), the code page and the
// doc strings contribute only record ids and sizes to the V3 data, and so on. Nothing here decides whether a
// signature is good; signature.ts compares a digest of these bytes with the signed one.
//
// Every input is attacker data. The dir stream is walked again from its raw bytes (the parsed OvbaDir drops the
// record bytes the algorithms hash), with the same ordering rules as dir.ts; anything it does not expect is an
// OvbaError, never a guess. Each output is measured in a first pass and refused over NORMALIZED_CAP before one
// exact-size buffer is allocated and filled in a second pass, so a crafted project (thousands of one-byte form
// streams, each padded to 1023 bytes) can neither allocate past the cap nor make a buffer regrow.
//
// Where the spec text has not been confirmed against an Office-signed file, the result says so (`uncertain`), so
// the verifier can report "cannot check" rather than "broken" on a mismatch; an uncertain result never makes a
// signature valid. Only Content Normalized Data is confirmed, on the signed corpus file (a legacy MD5 signature).
// Forms Normalized Data (the agile signature's second half; the order of a designer storage's elements is taken as
// IStorage enumeration order, the compound-file name order), V3 Content Normalized Data (among others a
// REFERENCEORIGINAL, where the spec appends only the original's own fields, not its REFERENCECONTROL, and the line
// split after a CR LF LF) and Project Normalized Data (the PROJECT properties kept and dropped, the designer
// storages) have no Office-signed agile or V3 sample to confirm them, so they are always uncertain.

// The largest normalized output: every decompressed source byte at most once plus a line feed per line (V3), and
// the padded designer streams, all within twice the per-project decompression cap.
export const NORMALIZED_CAP = 2 * MACRO_PROJECT_LIMITS.decompressedPerProject

// Whether an Office-signed sample confirms the V3 readings (V3 Content and Project Normalized Data) and Forms
// Normalized Data. Until one does, every such result is uncertain, and only the cases above stay uncertain after.
const V3_CONFIRMED = false
const FORMS_CONFIRMED = false

export interface OvbaNormalized {
	readonly data: Uint8Array
	// The bytes follow a reading of the spec that no Office-signed sample has confirmed.
	readonly uncertain: boolean
}

// One entry of a designer storage, in compound-file name order.
export type OvbaStorageEntry =
	| { readonly kind: "stream"; readonly name: string; readonly bytes: Uint8Array }
	| { readonly kind: "storage"; readonly name: string; readonly entries: readonly OvbaStorageEntry[] }

export interface OvbaNormalizationModule {
	// MODULENAME and MODULENAMEUNICODE come from the dir stream; this is the decompressed source (after
	// MODULEOFFSET), the same bytes readModuleStream produced.
	readonly source: Uint8Array
}

export interface OvbaNormalizationInput {
	// The decompressed dir stream.
	readonly dir: Uint8Array
	// The raw PROJECT stream.
	readonly project: Uint8Array
	// PROJECTCODEPAGE, for the module names the PROJECT stream lists.
	readonly codepage: number
	// In dir order.
	readonly modules: readonly OvbaNormalizationModule[]
	// Designer storages by module name, lower-cased (VBA names compare case-insensitively); a designer module whose
	// storage is missing or empty is absent.
	readonly designers: ReadonlyMap<string, readonly OvbaStorageEntry[]>
}

// --- Output in two passes ---

// Counts bytes, or writes them into a buffer sized by an earlier count.
class Sink {
	readonly #out: Uint8Array | undefined
	length = 0

	constructor(out?: Uint8Array) {
		this.#out = out
	}

	#reserve(count: number): void {
		if (this.length + count > NORMALIZED_CAP) {
			throw new OvbaError("limit", "The macro project's signed data is larger than the limit")
		}
	}

	byte(value: number): void {
		this.#reserve(1)

		if (this.#out !== undefined) {
			this.#out[this.length] = value
		}

		this.length++
	}

	bytes(data: Uint8Array, start = 0, end = data.length): void {
		this.#reserve(end - start)

		if (this.#out !== undefined) {
			this.#out.set(data.subarray(start, end), this.length)
		}

		this.length += end - start
	}

	zeros(count: number): void {
		// The buffer is zero-filled already.
		this.#reserve(count)
		this.length += count
	}
}

function build(emit: (sink: Sink) => void): Uint8Array {
	const measure = new Sink()

	emit(measure)

	const out = new Uint8Array(measure.length)
	const fill = new Sink(out)

	emit(fill)

	if (fill.length !== out.length) {
		throw new Error("Normalized data changed length between passes")
	}

	return out
}

// --- The raw dir stream ---

interface DirSpan {
	readonly id: number
	// The record header (id u16, then size u32 or, for PROJECTVERSION, Reserved u32).
	readonly start: number
	readonly payload: number
	readonly end: number
}

const HEADER_BYTES = 6

function u16At(data: Uint8Array, at: number): number {
	return data[at]! | (data[at + 1]! << 8)
}

function u32At(data: Uint8Array, at: number): number {
	return (data[at]! | (data[at + 1]! << 8) | (data[at + 2]! << 16) | (data[at + 3]! << 24)) >>> 0
}

// The dir stream as record spans. PROJECTVERSION's size field is a reserved 4 followed by 6 bytes (dir.ts).
function dirSpans(dir: Uint8Array): DirSpan[] {
	if (dir.length > MACRO_PROJECT_LIMITS.decompressedPerStream) {
		throw new OvbaError("limit", "A macro stream decompresses to more than the limit")
	}

	const spans: DirSpan[] = []
	let pos = 0

	while (pos < dir.length) {
		if (spans.length >= MACRO_PROJECT_LIMITS.dirRecords) {
			throw new OvbaError("limit", "The macro project's dir stream has more records than the limit")
		}

		if (pos + HEADER_BYTES > dir.length) {
			throw new OvbaError("corrupt", "The dir stream ends inside a record header")
		}

		const id = u16At(dir, pos)
		const size = u32At(dir, pos + 2)
		const payload = pos + HEADER_BYTES

		if (id === DIR_RECORD.version && size !== 4) {
			throw new OvbaError("corrupt", "The dir stream's project version record is malformed")
		}

		const length = id === DIR_RECORD.version ? 6 : size

		if (length > dir.length - payload) {
			throw new OvbaError("corrupt", "A dir stream record is larger than the stream")
		}

		spans.push({ id, start: pos, payload, end: payload + length })
		pos = payload + length
	}

	return spans
}

// Walks the spans in the order dir.ts accepts them.
class DirCursor {
	readonly dir: Uint8Array
	readonly #spans: readonly DirSpan[]
	#at = 0

	constructor(dir: Uint8Array) {
		this.dir = dir
		this.#spans = dirSpans(dir)
	}

	peek(): number | undefined {
		return this.#spans[this.#at]?.id
	}

	next(id: number, what: string): DirSpan {
		const span = this.#spans[this.#at]

		if (span === undefined || span.id !== id) {
			throw new OvbaError("corrupt", `The dir stream has no ${what} where the signed data expects it`)
		}

		this.#at++

		return span
	}

	optional(id: number): DirSpan | undefined {
		if (this.peek() !== id) {
			return undefined
		}

		return this.#spans[this.#at++]
	}

	end(): void {
		if (this.#at !== this.#spans.length) {
			throw new OvbaError("corrupt", "The dir stream has records after its end")
		}
	}
}

// Appends a whole record (header and payload).
function whole(sink: Sink, cursor: DirCursor, span: DirSpan): void {
	sink.bytes(cursor.dir, span.start, span.end)
}

// Appends a record's id and size field only.
function header(sink: Sink, cursor: DirCursor, span: DirSpan): void {
	sink.bytes(cursor.dir, span.start, span.payload)
}

// Appends a record's id and payload, without its size field (the spec lists the inner fields only).
function idAndPayload(sink: Sink, cursor: DirCursor, span: DirSpan): void {
	sink.bytes(cursor.dir, span.start, span.start + 2)
	sink.bytes(cursor.dir, span.payload, span.end)
}

function payload(sink: Sink, cursor: DirCursor, span: DirSpan): void {
	sink.bytes(cursor.dir, span.payload, span.end)
}

const REFERENCE_IDS: ReadonlySet<number> = new Set([
	DIR_RECORD.referenceName,
	DIR_RECORD.referenceNameUnicode,
	DIR_RECORD.referenceRegistered,
	DIR_RECORD.referenceProject,
	DIR_RECORD.referenceControl,
	DIR_RECORD.referenceControlExtended,
	DIR_RECORD.referenceOriginal
])

// The records of one module, MODULENAME through its terminator.
interface ModuleSpans {
	readonly name: DirSpan
	readonly nameUnicode: DirSpan | undefined
	readonly procedural: DirSpan | undefined
	readonly readOnly: DirSpan | undefined
	readonly private: DirSpan | undefined
}

function moduleSpans(cursor: DirCursor): ModuleSpans {
	const name = cursor.next(DIR_RECORD.moduleName, "module name")
	const nameUnicode = cursor.optional(DIR_RECORD.moduleNameUnicode)

	cursor.next(DIR_RECORD.moduleStreamName, "module stream name")
	cursor.optional(DIR_RECORD.moduleStreamNameUnicode)
	cursor.next(DIR_RECORD.moduleDocString, "module doc string")
	cursor.optional(DIR_RECORD.moduleDocStringUnicode)
	cursor.next(DIR_RECORD.moduleOffset, "module offset")
	cursor.next(DIR_RECORD.moduleHelpContext, "module help context")
	cursor.next(DIR_RECORD.moduleCookie, "module cookie")

	const procedural = cursor.optional(DIR_RECORD.moduleProcedural)

	if (procedural === undefined) {
		cursor.next(DIR_RECORD.moduleNonProcedural, "module type")
	}

	const readOnly = cursor.optional(DIR_RECORD.moduleReadOnly)
	const isPrivate = cursor.optional(DIR_RECORD.modulePrivate)

	cursor.next(DIR_RECORD.moduleTerminator, "module terminator")

	return { name, nameUnicode, procedural, readOnly, private: isPrivate }
}

// The project information records, then the references (each handed to `reference` with the cursor positioned
// at it), then the module count and cookie; the modules come next.
interface InformationSpans {
	readonly sysKind: DirSpan
	readonly lcid: DirSpan
	readonly lcidInvoke: DirSpan
	readonly codepage: DirSpan
	readonly name: DirSpan
	readonly docString: DirSpan
	readonly docStringUnicode: DirSpan | undefined
	readonly helpFile: DirSpan
	readonly helpFileUnicode: DirSpan | undefined
	readonly helpContext: DirSpan
	readonly libFlags: DirSpan
	readonly version: DirSpan
	readonly constants: DirSpan
	readonly constantsUnicode: DirSpan | undefined
}

function informationSpans(cursor: DirCursor): InformationSpans {
	const sysKind = cursor.next(DIR_RECORD.sysKind, "system kind")

	cursor.optional(DIR_RECORD.compatVersion)

	const lcid = cursor.next(DIR_RECORD.lcid, "project LCID")
	const lcidInvoke = cursor.next(DIR_RECORD.lcidInvoke, "project invoke LCID")
	const codepage = cursor.next(DIR_RECORD.codepage, "project code page")
	const name = cursor.next(DIR_RECORD.name, "project name")
	const docString = cursor.next(DIR_RECORD.docString, "project doc string")
	const docStringUnicode = cursor.optional(DIR_RECORD.docStringUnicode)
	const helpFile = cursor.next(DIR_RECORD.helpFile, "project help file")
	const helpFileUnicode = cursor.optional(DIR_RECORD.helpFileUnicode)
	const helpContext = cursor.next(DIR_RECORD.helpContext, "project help context")
	const libFlags = cursor.next(DIR_RECORD.libFlags, "project library flags")
	const version = cursor.next(DIR_RECORD.version, "project version")
	const constants = cursor.next(DIR_RECORD.constants, "project constants")
	const constantsUnicode = cursor.optional(DIR_RECORD.constantsUnicode)

	return {
		sysKind,
		lcid,
		lcidInvoke,
		codepage,
		name,
		docString,
		docStringUnicode,
		helpFile,
		helpFileUnicode,
		helpContext,
		libFlags,
		version,
		constants,
		constantsUnicode
	}
}

// The reference records, MODULES excluded, in order.
function referenceSpans(cursor: DirCursor): DirSpan[] {
	const spans: DirSpan[] = []

	for (let id = cursor.peek(); id !== DIR_RECORD.modules; id = cursor.peek()) {
		if (id === undefined || !REFERENCE_IDS.has(id)) {
			throw new OvbaError("corrupt", "The dir stream has a record among its references that is not one")
		}

		spans.push(cursor.next(id, "reference"))
	}

	return spans
}

// The modules after MODULES and PROJECTCOOKIE, then the terminator; checks the module count against `expected`.
function moduleList(cursor: DirCursor, expected: number): { modules: ModuleSpans[]; terminator: DirSpan } {
	const modules: ModuleSpans[] = []

	while (cursor.peek() === DIR_RECORD.moduleName) {
		if (modules.length >= expected) {
			throw new OvbaError("corrupt", "The dir stream lists more modules than the project read")
		}

		modules.push(moduleSpans(cursor))
	}

	if (modules.length !== expected) {
		throw new OvbaError("corrupt", "The dir stream lists fewer modules than the project read")
	}

	const terminator = cursor.next(DIR_RECORD.terminator, "terminator")

	cursor.end()

	return { modules, terminator }
}

// --- Module text ---

const ATTRIBUTE = [0x61, 0x74, 0x74, 0x72, 0x69, 0x62, 0x75, 0x74, 0x65] // "attribute"

function lowerAscii(byte: number): number {
	return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte
}

// Whether text[start, end) starts with `prefix` (lower-case ASCII bytes), ignoring ASCII case.
function startsWithIgnoringCase(text: Uint8Array, start: number, end: number, prefix: readonly number[]): boolean {
	if (end - start < prefix.length) {
		return false
	}

	for (let i = 0; i < prefix.length; i++) {
		if (lowerAscii(text[start + i]!) !== prefix[i]) {
			return false
		}
	}

	return true
}

function asciiBytes(text: string): number[] {
	return Array.from(text, char => char.charCodeAt(0))
}

// [MS-OVBA] §2.4.2.1: CR ends a line, as does an LF not after a CR; an LF after a CR is dropped. Calls `line` with each
// line's [start, end), the text after the last break included (empty when the text ends in a break).
function legacyLines(text: Uint8Array, line: (start: number, end: number) => void): void {
	let start = 0
	let previous = -1

	for (let i = 0; i < text.length; i++) {
		const char = text[i]!

		if (char === 0x0d || (char === 0x0a && previous !== 0x0d)) {
			line(start, i)
			start = i + 1
		} else if (char === 0x0a) {
			// The LF of a CR LF: not part of any line.
			start = i + 1
		}

		previous = char
	}

	line(start, text.length)
}

// [MS-OVBA] §2.4.2.5: as legacyLines, except that an LF after a CR is skipped without becoming the previous character, so
// every LF of a CR LF LF... run is dropped.
function v3Lines(text: Uint8Array, line: (start: number, end: number) => void): void {
	let start = 0
	let previous = -1

	for (let i = 0; i < text.length; i++) {
		const char = text[i]!

		if (char === 0x0a && previous === 0x0d) {
			start = i + 1

			continue
		}

		if (char === 0x0d || char === 0x0a) {
			line(start, i)
			start = i + 1
		}

		previous = char
	}

	line(start, text.length)
}

// A CR LF followed by another LF: the one place the V3 line split differs from the legacy one, unconfirmed.
function hasCrLfLf(text: Uint8Array): boolean {
	for (let i = text.indexOf(0x0d); i !== -1 && i + 2 < text.length; i = text.indexOf(0x0d, i + 1)) {
		if (text[i + 1] === 0x0a && text[i + 2] === 0x0a) {
			return true
		}
	}

	return false
}

// --- Content Normalized Data ([MS-OVBA] §2.4.2.1) ---

export function contentNormalizedData(input: OvbaNormalizationInput): OvbaNormalized {
	const data = build(sink => {
		const cursor = new DirCursor(input.dir)
		const info = informationSpans(cursor)

		payload(sink, cursor, info.name)
		payload(sink, cursor, info.constants)

		for (const span of referenceSpans(cursor)) {
			if (span.id === DIR_RECORD.referenceRegistered) {
				sink.byte(0x7b)
			} else if (span.id === DIR_RECORD.referenceProject) {
				// SizeOfLibidAbsolute, LibidAbsolute, SizeOfLibidRelative, LibidRelative, MajorVersion and MinorVersion
				// (the whole payload) followed by 0x00, copied up to the first 0x00.
				const zero = input.dir.subarray(span.payload, span.end).indexOf(0)

				sink.bytes(input.dir, span.payload, zero === -1 ? span.end : span.payload + zero)
			}
		}

		cursor.next(DIR_RECORD.modules, "module count")
		cursor.next(DIR_RECORD.cookie, "project cookie")
		moduleList(cursor, input.modules.length)

		for (const module of input.modules) {
			const text = module.source

			legacyLines(text, (start, end) => {
				if (!startsWithIgnoringCase(text, start, end, ATTRIBUTE)) {
					sink.bytes(text, start, end)
				}
			})
		}
	})

	return { data, uncertain: false }
}

// --- V3 Content Normalized Data ([MS-OVBA] §2.4.2.5) ---

const LF = 0x0a
const VB_NAME = asciiBytes("attribute vb_name = ")
const DEFAULT_ATTRIBUTES: readonly Uint8Array[] = [
	'Attribute VB_Base = "0{00020820-0000-0000-C000-000000000046}"',
	"Attribute VB_GlobalNameSpace = False",
	"Attribute VB_Creatable = False",
	"Attribute VB_PredeclaredId = True",
	"Attribute VB_Exposed = True",
	"Attribute VB_TemplateDerived = False",
	"Attribute VB_Customizable = True"
].map(line => Uint8Array.from(asciiBytes(line)))

function isDefaultAttribute(text: Uint8Array, start: number, end: number): boolean {
	return DEFAULT_ATTRIBUTES.some(attribute => {
		if (attribute.length !== end - start) {
			return false
		}

		for (let i = 0; i < attribute.length; i++) {
			if (attribute[i] !== text[start + i]) {
				return false
			}
		}

		return true
	})
}

// V3 reference records: each REFERENCENAME (and its Unicode twin) whole; REFERENCEREGISTERED, REFERENCEPROJECT,
// REFERENCECONTROL and its extended part as id and fields, without their size fields; REFERENCEORIGINAL whole but
// not the REFERENCECONTROL (with its optional name and extended part) it contains.
function v3References(sink: Sink, cursor: DirCursor, spans: readonly DirSpan[]): boolean {
	let original = false
	let insideOriginal = false

	for (const span of spans) {
		if (insideOriginal) {
			// The contained REFERENCECONTROL ends with its extended part.
			insideOriginal = span.id !== DIR_RECORD.referenceControlExtended

			continue
		}

		switch (span.id) {
			case DIR_RECORD.referenceName:
			case DIR_RECORD.referenceNameUnicode:
				whole(sink, cursor, span)

				break
			case DIR_RECORD.referenceOriginal:
				whole(sink, cursor, span)
				original = true
				insideOriginal = true

				break
			default:
				idAndPayload(sink, cursor, span)
		}
	}

	if (insideOriginal) {
		throw new OvbaError("corrupt", "The dir stream's REFERENCEORIGINAL has no complete REFERENCECONTROL")
	}

	return original
}

export function v3ContentNormalizedData(input: OvbaNormalizationInput): OvbaNormalized {
	let uncertain = false
	const data = build(sink => {
		const cursor = new DirCursor(input.dir)
		const info = informationSpans(cursor)

		header(sink, cursor, info.sysKind)
		whole(sink, cursor, info.lcid)
		whole(sink, cursor, info.lcidInvoke)
		header(sink, cursor, info.codepage)
		whole(sink, cursor, info.name)
		header(sink, cursor, info.docString)

		if (info.docStringUnicode !== undefined) {
			header(sink, cursor, info.docStringUnicode)
		}

		header(sink, cursor, info.helpFile)

		if (info.helpFileUnicode !== undefined) {
			header(sink, cursor, info.helpFileUnicode)
		}

		header(sink, cursor, info.helpContext)
		whole(sink, cursor, info.libFlags)
		// Id, Reserved (the size field), VersionMajor and VersionMinor: the whole record.
		whole(sink, cursor, info.version)
		whole(sink, cursor, info.constants)

		if (info.constantsUnicode !== undefined) {
			whole(sink, cursor, info.constantsUnicode)
		}

		uncertain = v3References(sink, cursor, referenceSpans(cursor))

		header(sink, cursor, cursor.next(DIR_RECORD.modules, "module count"))
		header(sink, cursor, cursor.next(DIR_RECORD.cookie, "project cookie"))

		const { modules, terminator } = moduleList(cursor, input.modules.length)

		for (let i = 0; i < modules.length; i++) {
			const spans = modules[i]!
			const text = input.modules[i]!.source

			// TypeRecord only when procedural, ReadOnly and Private when present: Id and Reserved (the size field).
			for (const flag of [spans.procedural, spans.readOnly, spans.private]) {
				if (flag !== undefined) {
					header(sink, cursor, flag)
				}
			}

			let hashName = false

			v3Lines(text, (start, end) => {
				if (startsWithIgnoringCase(text, start, end, ATTRIBUTE)) {
					if (startsWithIgnoringCase(text, start, end, VB_NAME) || isDefaultAttribute(text, start, end)) {
						return
					}
				}

				hashName = true
				sink.bytes(text, start, end)
				sink.byte(LF)
			})

			if (hashName) {
				payload(sink, cursor, spans.nameUnicode ?? spans.name)
				sink.byte(LF)
			}

			if (!uncertain && hasCrLfLf(text)) {
				uncertain = true
			}
		}

		// Id and Reserved: the whole terminator record.
		whole(sink, cursor, terminator)
	})

	return { data, uncertain: uncertain || !V3_CONFIRMED }
}

// --- Forms Normalized Data ([MS-OVBA] §2.4.2.2) ---

const PAD = 1023

// NormalizeStorage: every stream padded with zeros to a multiple of 1023 bytes (an empty stream adds nothing),
// every storage recursively, in the stored order. Walked with an explicit stack: a compound file can nest storages
// thousands deep, past the call stack.
function normalizeStorage(sink: Sink, entries: readonly OvbaStorageEntry[]): void {
	const stack: OvbaStorageEntry[] = []

	for (let i = entries.length - 1; i >= 0; i--) {
		stack.push(entries[i]!)
	}

	for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
		if (entry.kind === "storage") {
			for (let i = entry.entries.length - 1; i >= 0; i--) {
				stack.push(entry.entries[i]!)
			}

			continue
		}

		sink.bytes(entry.bytes)

		const rest = entry.bytes.length % PAD

		if (rest !== 0) {
			sink.zeros(PAD - rest)
		}
	}
}

interface ProjectLine {
	readonly start: number
	readonly end: number
}

// The non-empty lines of the PROJECT stream, split at CR and LF (NWLN is CR LF or LF CR).
function projectLines(data: Uint8Array): ProjectLine[] {
	const lines: ProjectLine[] = []
	let start = 0

	for (let i = 0; i <= data.length; i++) {
		if (i === data.length || data[i] === 0x0d || data[i] === 0x0a) {
			if (i > start) {
				lines.push({ start, end: i })
			}

			start = i + 1
		}
	}

	return lines
}

const BASE_CLASS = "baseclass"
const EXCLUDED_PROPERTIES: ReadonlySet<string> = new Set(["id", "document", "cmg", "dpb", "gc"])
const HOST_EXTENDER_INFO = asciiBytes("[host extender info]")
const HOST_EXTENDER_LABEL = Uint8Array.from(asciiBytes("Host Extender Info"))

interface ProjectProperty {
	readonly line: ProjectLine
	readonly equals: number
	// The name before the "=", trimmed and lower-cased as parseProjectStream reads it.
	readonly key: string
	// For a BaseClass= line, its module's designer storage.
	readonly storage: readonly OvbaStorageEntry[] | undefined
}

// The ProjectProperties lines: those before the first section header that hold "=". Keys and module names are
// trimmed like parseProjectStream does, so a line is a form here exactly when it is one there. A second BaseClass=
// for the same module is refused: Office never writes one, and each would walk the designer storage again (empty
// streams cost no output, so the size cap would not bound the work).
function properties(input: OvbaNormalizationInput, lines: readonly ProjectLine[]): ProjectProperty[] {
	const data = input.project
	const out: ProjectProperty[] = []
	const forms = new Set<string>()

	for (const line of lines) {
		if (data[line.start] === 0x5b) {
			break
		}

		const at = data.subarray(line.start, line.end).indexOf(0x3d)

		if (at <= 0) {
			continue
		}

		const equals = line.start + at
		const key = decodeCodepage(data, line.start, equals, input.codepage).trim().toLowerCase()
		let storage: readonly OvbaStorageEntry[] | undefined

		if (key === BASE_CLASS) {
			const name = decodeCodepage(data, equals + 1, line.end, input.codepage)
				.trim()
				.toLowerCase()

			if (forms.has(name)) {
				throw new OvbaError("corrupt", "The PROJECT stream names a designer module twice")
			}

			forms.add(name)
			storage = input.designers.get(name)

			if (storage === undefined) {
				throw new OvbaError("corrupt", "A designer module of the macro project has no designer storage")
			}
		}

		out.push({ line, equals, key, storage })
	}

	return out
}

export function formsNormalizedData(input: OvbaNormalizationInput): OvbaNormalized {
	let designers = false
	const props = properties(input, projectLines(input.project))
	const data = build(sink => {
		for (const { storage } of props) {
			if (storage !== undefined) {
				designers = true
				normalizeStorage(sink, storage)
			}
		}
	})

	return { data, uncertain: designers || !FORMS_CONFIRMED }
}

// --- Project Normalized Data ([MS-OVBA] §2.4.2.6) ---

export function projectNormalizedData(input: OvbaNormalizationInput): OvbaNormalized {
	let designers = false
	const project = input.project
	const lines = projectLines(project)
	const props = properties(input, lines)
	const data = build(sink => {
		for (const { line, equals, key, storage } of props) {
			if (storage !== undefined) {
				designers = true
				normalizeStorage(sink, storage)
			}

			if (!EXCLUDED_PROPERTIES.has(key)) {
				// The property name and its value, without the "=".
				sink.bytes(project, line.start, equals)
				sink.bytes(project, equals + 1, line.end)
			}
		}

		const section = lines.findIndex(
			line =>
				line.end - line.start === HOST_EXTENDER_INFO.length &&
				startsWithIgnoringCase(project, line.start, line.end, HOST_EXTENDER_INFO)
		)

		if (section !== -1) {
			sink.bytes(HOST_EXTENDER_LABEL)

			// Every HostExtenderRef up to the next section, without its line break.
			for (let i = section + 1; i < lines.length && project[lines[i]!.start] !== 0x5b; i++) {
				sink.bytes(project, lines[i]!.start, lines[i]!.end)
			}
		}
	})

	return { data, uncertain: designers || !V3_CONFIRMED }
}

// --- Reading the input ---

interface DesignerStream {
	readonly path: string
	// upperName(path), computed once per path.
	readonly upper: string
	readonly bytes: Uint8Array
}

// Builds the tree without recursion: a compound file can nest storages thousands deep, past the call stack.
function storageTree(prefixLength: number, streams: readonly DesignerStream[]): OvbaStorageEntry[] {
	interface Node {
		readonly name: string
		bytes: Uint8Array | undefined
		readonly children: Map<string, Node>
	}

	const root: Node = { name: "", bytes: undefined, children: new Map() }

	for (const { path, upper, bytes } of streams) {
		const names = path.slice(prefixLength).split("/")
		const keys = upper.slice(prefixLength).split("/")
		let node = root

		for (let i = 0; i < names.length; i++) {
			const name = names[i]!
			const key = keys[i]!
			let child = node.children.get(key)

			if (child === undefined) {
				child = { name, bytes: undefined, children: new Map() }
				node.children.set(key, child)
			}

			if (i === names.length - 1) {
				if (child.bytes !== undefined || child.children.size > 0) {
					throw new OvbaError("corrupt", "A designer storage has two entries of the same name")
				}

				child.bytes = bytes
			} else if (child.bytes !== undefined) {
				throw new OvbaError("corrupt", "A designer storage has two entries of the same name")
			}

			node = child
		}
	}

	const top: OvbaStorageEntry[] = []
	const stack: { node: Node; out: OvbaStorageEntry[] }[] = [{ node: root, out: top }]

	for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
		const children = [...item.node.children.values()].sort((a, b) => compareNames(a.name, b.name))

		for (const child of children) {
			if (child.bytes === undefined) {
				const entries: OvbaStorageEntry[] = []

				item.out.push({ kind: "storage", name: child.name, entries })
				stack.push({ node: child, out: entries })
			} else {
				item.out.push({ kind: "stream", name: child.name, bytes: child.bytes })
			}
		}
	}

	return top
}

// Gathers the input from a located source and the project readOvbaProject read from it: the dir stream is read and
// decompressed once more (its own budget), the module sources and the PROJECT stream are reused, and the designer
// storages of the PROJECT stream's BaseClass= modules are read stream by stream. Throws OvbaError.
export async function readNormalizationInput(source: MacroSource, project: OvbaProject): Promise<OvbaNormalizationInput> {
	const rawDir = await source.read(OVBA_PATHS.dir)

	if (rawDir === undefined) {
		throw new OvbaError("corrupt", "The macro project has no VBA/dir stream")
	}

	const dir = decompressContainer(rawDir, new OvbaDecompressBudget())
	const designers = new Map<string, readonly OvbaStorageEntry[]>()
	// The stream paths by their upper-cased first name, built on the first form module: each path is upper-cased
	// once, not once per form module.
	let byStorage: Map<string, { path: string; upper: string }[]> | undefined
	let total = 0

	for (const module of project.dir.modules) {
		const key = module.name.toLowerCase()

		if (project.project.modules.get(key) !== "form" || designers.has(key)) {
			continue
		}

		if (byStorage === undefined) {
			byStorage = new Map()

			for (const path of source.paths) {
				const upper = upperName(path)
				const slash = upper.indexOf("/")

				if (slash === -1) {
					continue
				}

				const first = upper.slice(0, slash)
				let group = byStorage.get(first)

				if (group === undefined) {
					group = []
					byStorage.set(first, group)
				}

				group.push({ path, upper })
			}
		}

		const prefix = `${upperName(module.streamName)}/`
		const streams: DesignerStream[] = []

		for (const { path, upper } of byStorage.get(prefix.slice(0, prefix.indexOf("/"))) ?? []) {
			if (!upper.startsWith(prefix)) {
				continue
			}

			const bytes = await source.read(path)

			if (bytes === undefined) {
				throw new OvbaError("corrupt", "A designer stream of the macro project cannot be read")
			}

			total += bytes.length

			if (total > MACRO_PROJECT_LIMITS.projectBytes) {
				throw new OvbaError("limit", "The macro project is larger than the limit")
			}

			streams.push({ path, upper, bytes })
		}

		if (streams.length > 0) {
			designers.set(key, storageTree(prefix.length, streams))
		}
	}

	return {
		dir,
		project: project.projectBytes,
		codepage: project.dir.codepage,
		modules: project.modules.map(module => ({ source: module.stream.sourceBytes })),
		designers
	}
}
