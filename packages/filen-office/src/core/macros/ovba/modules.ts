import { decodeCodepage } from "../../text/codepage"
import { isBlank } from "../blank"
import { isIdentPart, isIdentStart } from "../identifier"
import { MACRO_PROJECT_LIMITS } from "../limits"
import type { MacroAttribute, MacroContainer, MacroModule, MacroModuleKind, MacroProject, MacroSource, MacroXlm } from "../types"
import { OvbaDecompressBudget, OvbaError, decompressContainer } from "./decompress"
import { parseDir, type OvbaDir, type OvbaDirModule } from "./dir"
import { parseProjectStream, type OvbaProjectStream } from "./project"

// Module streams ([MS-OVBA] §2.3.4.3) and the whole-project read. A module
// stream is the PerformanceCache (p-code, bytes [0, MODULEOFFSET)), which is never run and only kept for the
// stomping check, followed by the compressed source. The source is decoded with PROJECTCODEPAGE, capped at
// MACRO_PROJECT_LIMITS.sourcePerModule decompressed bytes, and its `Attribute VB_*` lines are split off.
//
// readOvbaProject never throws for bad bytes: any OvbaError (an unknown dir id, a size lie, a cap) makes the whole
// project unreadable, with a reason. Nothing is skipped and no partial project is returned, so a crafted stream can
// neither hide a module nor hide that the file has macros.

// Paths of the project's streams, relative to the project root (MacroSource.paths).
export const OVBA_PATHS = Object.freeze({
	project: "PROJECT",
	dir: "VBA/dir",
	vbaProject: "VBA/_VBA_PROJECT"
})

export function moduleStreamPath(streamName: string): string {
	return `VBA/${streamName}`
}

// _VBA_PROJECT Reserved1 ([MS-OVBA] §2.3.4.1).
const VBA_PROJECT_RESERVED1 = 0x61cc

// The _VBA_PROJECT header: only Reserved1 is checked, and Version is returned; the cache after it is
// ignored here.
export function readVbaProjectHeader(data: Uint8Array): { readonly version: number } {
	if (data.length < 7 || (data[0]! | (data[1]! << 8)) !== VBA_PROJECT_RESERVED1) {
		throw new OvbaError("corrupt", "The _VBA_PROJECT stream has the wrong header")
	}

	return { version: data[2]! | (data[3]! << 8) }
}

export interface OvbaSourceText {
	// The source without its attribute lines; every other byte, line breaks included, as decoded.
	readonly source: string
	readonly attributes: readonly MacroAttribute[]
}

function isSpace(char: string | undefined): boolean {
	return char !== undefined && isBlank(char.charCodeAt(0))
}

function isIdentifierChar(char: string | undefined, first: boolean): boolean {
	if (char === undefined) {
		return false
	}

	const code = char.charCodeAt(0)

	return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || (!first && code >= 0x30 && code <= 0x39)
}

// `Attribute [Member.]VB_Name = Value [' comment]` with optional indentation, where Value is one quoted string or
// one literal token; undefined for any other line. Member is any identifier the lexer reads (Unicode letters too)
// and may also start with an underscore; the attribute's name and a literal are ASCII. Parsed by hand; only the first
// identifier is read twice, so the cost is linear in the line.
function parseAttributeLine(line: string): MacroAttribute | undefined {
	let pos = 0

	while (isSpace(line[pos])) {
		pos++
	}

	if (line.slice(pos, pos + 9).toLowerCase() !== "attribute" || !isSpace(line[pos + 9])) {
		return undefined
	}

	pos += 9

	while (isSpace(line[pos])) {
		pos++
	}

	const readIdentifier = (): string | undefined => {
		const start = pos

		if (!isIdentifierChar(line[pos], true)) {
			return undefined
		}

		while (isIdentifierChar(line[pos], false)) {
			pos++
		}

		return line.slice(start, pos)
	}

	const first = pos
	let member: string | undefined

	if (line[pos] === "_" || isIdentStart(line.charCodeAt(pos))) {
		while (isIdentPart(line.charCodeAt(pos))) {
			pos++
		}
	}

	if (pos > first && line[pos] === ".") {
		member = line.slice(first, pos)
		pos++
	} else {
		pos = first
	}

	const name = readIdentifier()

	if (name === undefined || name.slice(0, 3).toLowerCase() !== "vb_") {
		return undefined
	}

	while (isSpace(line[pos])) {
		pos++
	}

	if (line[pos] !== "=") {
		return undefined
	}

	pos++

	while (isSpace(line[pos])) {
		pos++
	}

	let value: string

	if (line[pos] === '"') {
		// One quoted string, "" standing for one quote; an unclosed one is not an attribute.
		let out = ""
		let at = pos + 1
		let closed = false

		while (at < line.length) {
			const char = line[at]!

			if (char === '"') {
				if (line[at + 1] === '"') {
					out += '"'
					at += 2

					continue
				}

				closed = true
				at++

				break
			}

			out += char
			at++
		}

		if (!closed) {
			return undefined
		}

		value = out
		pos = at
	} else {
		// One literal token (True, 0, -1, &H8000), kept as written; a sign only in front.
		const start = pos

		if (line[pos] === "-" || line[pos] === "+") {
			pos++
		}

		while (pos < line.length && isLiteralChar(line[pos]!)) {
			pos++
		}

		if (pos === start || !isLiteralChar(line[pos - 1]!)) {
			return undefined
		}

		value = line.slice(start, pos)
	}

	while (isSpace(line[pos])) {
		pos++
	}

	// Only a comment may follow the value: anything else (": Shell ...") is a statement and keeps the line in the
	// source.
	if (pos < line.length && line[pos] !== "'") {
		return undefined
	}

	return { name, value, member }
}

function isLiteralChar(char: string): boolean {
	return isIdentifierChar(char, false) || char === "&" || char === "." || char === "#"
}

// A line continuation: "_" at the end of the line (trailing blanks allowed), alone or after a blank.
function endsWithContinuation(line: string): boolean {
	let end = line.length

	while (end > 0 && isSpace(line[end - 1])) {
		end--
	}

	return line[end - 1] === "_" && (end === 1 || isSpace(line[end - 2]))
}

// Splits the `Attribute VB_*` lines off a module's source. A line that continues the previous one (which ends in
// " _") is part of a statement and stays in the source, as does an `Attribute` line that is itself continued and
// any `Attribute` line that is not of the exact form above; the parser then sees it. What is removed is never
// shown and never run, so nothing but the attribute (and a comment) may be on a removed line.
export function splitAttributes(text: string): OvbaSourceText {
	const attributes: MacroAttribute[] = []
	const kept: string[] = []
	let keptFrom = 0
	let start = 0
	let continued = false

	while (start < text.length) {
		let end = start

		while (end < text.length && text[end] !== "\r" && text[end] !== "\n") {
			end++
		}

		const next = text[end] === "\r" && text[end + 1] === "\n" ? end + 2 : end + 1
		const line = text.slice(start, end)
		const continues = endsWithContinuation(line)
		const attribute = continued || continues ? undefined : parseAttributeLine(line)

		if (attribute !== undefined) {
			attributes.push(attribute)
			kept.push(text.slice(keptFrom, start))
			keptFrom = Math.min(next, text.length)
		}

		continued = continues
		start = next
	}

	if (attributes.length === 0) {
		return { source: text, attributes }
	}

	kept.push(text.slice(keptFrom))

	return { source: kept.join(""), attributes }
}

export interface OvbaModuleBytes {
	// Bytes [0, MODULEOFFSET): the PerformanceCache. A copy, so the whole raw stream is not kept alive with it.
	readonly performanceCache: Uint8Array
	// The decompressed source bytes, before decoding (signature normalization hashes these).
	readonly sourceBytes: Uint8Array
}

// The decoded source is split at once and only the split is returned, so the module's text is never held twice.
export interface OvbaModuleStream extends OvbaModuleBytes, OvbaSourceText {}

// Reads one module stream. Throws OvbaError.
export function readModuleStream(stream: Uint8Array, textOffset: number, codepage: number, budget: OvbaDecompressBudget): OvbaModuleStream {
	if (textOffset > stream.length) {
		throw new OvbaError("corrupt", "A module's source offset is past the end of its stream")
	}

	const sourceBytes = decompressContainer(stream.subarray(textOffset), budget, { streamCap: MACRO_PROJECT_LIMITS.sourcePerModule })

	const { source, attributes } = splitAttributes(decodeCodepage(sourceBytes, 0, sourceBytes.length, codepage))

	return { performanceCache: stream.slice(0, textOffset), sourceBytes, source, attributes }
}

// The module's kind: the dir stream decides procedural (standard) or not; for the rest the PROJECT stream tells a
// document from a class or a form. A non-procedural module the PROJECT stream does not list, or lists as a
// standard module, is a class: never a document module, which a crafted name such as "ThisWorkbook" cannot make
// it.
export function moduleKind(module: OvbaDirModule, project: OvbaProjectStream): MacroModuleKind {
	if (module.procedural) {
		return "standard"
	}

	const kind = project.modules.get(module.name.toLowerCase())

	return kind === undefined || kind === "standard" ? "class" : kind
}

export interface OvbaModule {
	readonly dir: OvbaDirModule
	readonly kind: MacroModuleKind
	readonly stream: OvbaModuleBytes
	readonly source: string
	readonly attributes: readonly MacroAttribute[]
}

export interface OvbaProject {
	readonly dir: OvbaDir
	// The raw PROJECT stream (signature normalization reads it) and its parse.
	readonly projectBytes: Uint8Array
	readonly project: OvbaProjectStream
	readonly vbaProjectVersion: number
	readonly modules: readonly OvbaModule[]
}

export type OvbaReadResult = { readonly ok: true; readonly project: OvbaProject } | { readonly ok: false; readonly reason: string }

// Reads the project's streams, charging every raw byte to one total: MACRO_PROJECT_LIMITS.projectBytes caps the
// project, not each stream, so streams read more than once (or many large ones) cannot add up past it.
class StreamReader {
	readonly #source: MacroSource
	#total = 0

	constructor(source: MacroSource) {
		this.#source = source
	}

	async read(path: string): Promise<Uint8Array> {
		const bytes = await this.#source.read(path)

		if (bytes === undefined) {
			throw new OvbaError("corrupt", `The macro project has no ${path} stream`)
		}

		this.#total += bytes.length

		if (this.#total > MACRO_PROJECT_LIMITS.projectBytes) {
			throw new OvbaError("limit", "The macro project is larger than the limit")
		}

		return bytes
	}
}

async function readProject(source: MacroSource, budget: OvbaDecompressBudget): Promise<OvbaProject> {
	const streams = new StreamReader(source)
	const dir = parseDir(decompressContainer(await streams.read(OVBA_PATHS.dir), budget))
	const projectBytes = await streams.read(OVBA_PATHS.project)
	const project = parseProjectStream(projectBytes, dir.codepage)
	const { version } = readVbaProjectHeader(await streams.read(OVBA_PATHS.vbaProject))
	const modules: OvbaModule[] = []

	// One stream at a time: each raw module stream is dropped once its source is decompressed (only a copy of its
	// PerformanceCache stays), and parseDir has made sure no two modules name the same compound-file stream.
	for (const module of dir.modules) {
		const {
			performanceCache,
			sourceBytes,
			source: text,
			attributes
		} = readModuleStream(await streams.read(moduleStreamPath(module.streamName)), module.textOffset, dir.codepage, budget)

		modules.push({
			dir: module,
			kind: moduleKind(module, project),
			stream: { performanceCache, sourceBytes },
			source: text,
			attributes
		})
	}

	return { dir, projectBytes, project, vbaProjectVersion: version, modules }
}

// Reads a located VBA project. Every stream must be there; any malformed byte or cap makes it unreadable.
export async function readOvbaProject(
	source: MacroSource,
	budget: OvbaDecompressBudget = new OvbaDecompressBudget()
): Promise<OvbaReadResult> {
	try {
		return { ok: true, project: await readProject(source, budget) }
	} catch (error) {
		if (error instanceof OvbaError) {
			return { ok: false, reason: error.message }
		}

		throw error
	}
}

export interface OvbaMacroProjectExtras {
	readonly xlm?: MacroXlm
	// Module names (as in the dir stream) whose p-code may not match the source (stomping.ts).
	readonly stomped?: ReadonlySet<string>
}

// The shared MacroProject for a read result.
export function ovbaMacroProject(container: MacroContainer, result: OvbaReadResult, extras: OvbaMacroProjectExtras = {}): MacroProject {
	const base = { container, language: "vba" as const, xlm: extras.xlm, scripts: [], dialogs: [] }

	if (!result.ok) {
		return { ...base, readable: false, reason: result.reason }
	}

	const { dir, project } = result.project
	const modules: MacroModule[] = result.project.modules.map(module => ({
		name: module.dir.name,
		kind: module.kind,
		library: undefined,
		source: module.source,
		attributes: module.attributes,
		hidden: module.dir.private,
		readOnly: module.dir.readOnly,
		stomped: extras.stomped?.has(module.dir.name) ?? false
	}))

	return {
		...base,
		readable: true,
		name: dir.name,
		codepage: dir.codepage,
		lockedForViewing: project.lockedForViewing,
		modules,
		refusedLibraries: [],
		projectReferences: dir.references
			.filter(reference => reference.kind === "project")
			.map(reference => reference.name ?? reference.libid),
		events: []
	}
}
