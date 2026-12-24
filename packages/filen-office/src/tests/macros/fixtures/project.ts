// A test-only builder of VBA projects ([MS-OVBA] §2.3): the dir stream record by record, the PROJECT stream,
// _VBA_PROJECT and the module streams, packed into a compound file with core/cfb/writer.ts. Every part can be
// overridden, so hostile fixtures (unknown ids, size lies, misplaced records, huge counts) are built from the same
// pieces as valid ones. It is never shipped.

import { CfbFile, cfbBytes, type CfbWriteEntry } from "../../../core/cfb"
import type { MacroSource } from "../../../core/macros/types"
import { bytesSource } from "../../../core/opc"
import { ovbaCompress } from "./ovbaCompress"

export interface DirRecord {
	readonly id: number
	readonly payload: Uint8Array
	// The size written in the header; the payload length when absent (a different value is a size lie).
	readonly size?: number
}

// Bytes of a string, one byte per UTF-16 unit (Latin-1); for code-page fixtures pass bytes directly.
export function latin1(text: string): Uint8Array {
	return Uint8Array.from(text, char => char.charCodeAt(0) & 0xff)
}

export function utf16le(text: string): Uint8Array {
	const out = new Uint8Array(text.length * 2)

	for (let i = 0; i < text.length; i++) {
		out[2 * i] = text.charCodeAt(i) & 0xff
		out[2 * i + 1] = text.charCodeAt(i) >> 8
	}

	return out
}

export function u16(value: number): Uint8Array {
	return Uint8Array.from([value & 0xff, (value >> 8) & 0xff])
}

export function u32(value: number): Uint8Array {
	return Uint8Array.from([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff])
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
	let at = 0

	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

function sized(bytes: Uint8Array): Uint8Array {
	return concat(u32(bytes.length), bytes)
}

export function record(id: number, payload: Uint8Array = new Uint8Array(0), size?: number): DirRecord {
	return size === undefined ? { id, payload } : { id, payload, size }
}

// Records to bytes. PROJECTVERSION is written with its quirk: size field 4, then 6 bytes.
export function encodeDir(records: readonly DirRecord[]): Uint8Array {
	return concat(...records.map(entry => concat(u16(entry.id), u32(entry.size ?? entry.payload.length), entry.payload)))
}

export type FixtureReference =
	| { readonly kind: "registered"; readonly name?: string; readonly nameUnicode?: boolean; readonly libid: string }
	| { readonly kind: "project"; readonly name?: string; readonly libid: string; readonly relative?: string }
	| {
			readonly kind: "control"
			readonly name?: string
			readonly libid: string
			readonly original?: string
			readonly extendedName?: string
	  }

export interface FixtureModule {
	readonly name: string
	// MBCS bytes of the name (MODULENAME); Latin-1 of `name` when absent.
	readonly nameBytes?: Uint8Array
	// MODULENAMEUNICODE: `name` when absent, false to leave the record out.
	readonly nameUnicode?: string | false
	readonly streamName?: string
	readonly kind: "standard" | "document" | "class" | "form"
	// The module source; Latin-1 encoded unless sourceBytes is given.
	readonly source?: string
	readonly sourceBytes?: Uint8Array
	readonly performanceCache?: Uint8Array
	// MODULEOFFSET; the PerformanceCache length when absent.
	readonly textOffset?: number
	readonly docString?: string
	readonly helpContext?: number
	readonly readOnly?: boolean
	readonly private?: boolean
}

export interface FixtureProject {
	readonly name?: string
	readonly codepage?: number
	readonly sysKind?: number
	// PROJECTCOMPATVERSION; false leaves it out.
	readonly compatVersion?: number | false
	readonly lcid?: number
	readonly docString?: string
	readonly helpFile?: string
	readonly helpContext?: number
	readonly versionMajor?: number
	readonly versionMinor?: number
	readonly constants?: string
	readonly references?: readonly FixtureReference[]
	readonly modules: readonly FixtureModule[]
	// PROJECT stream lines; generated from the modules when absent.
	readonly projectLines?: readonly string[]
	// DPB: the password data to obfuscate (a single 0x00 byte is "no password"); GC: the visibility state.
	readonly password?: Uint8Array | undefined
	readonly visibility?: number | undefined
}

function nameRecords(name: string, nameUnicode = true): DirRecord[] {
	return nameUnicode ? [record(0x16, latin1(name)), record(0x3e, utf16le(name))] : [record(0x16, latin1(name))]
}

export function referenceRecords(reference: FixtureReference): DirRecord[] {
	const out: DirRecord[] =
		reference.name === undefined ? [] : nameRecords(reference.name, reference.kind !== "registered" || reference.nameUnicode !== false)

	switch (reference.kind) {
		case "registered":
			out.push(record(0x0d, concat(sized(latin1(reference.libid)), u32(0), u16(0))))

			break
		case "project":
			out.push(record(0x0e, concat(sized(latin1(reference.libid)), sized(latin1(reference.relative ?? "")), u32(1), u16(0))))

			break
		case "control":
			if (reference.original !== undefined) {
				out.push(record(0x33, latin1(reference.original)))
			}

			out.push(record(0x2f, concat(sized(latin1(reference.libid)), u32(0), u16(0))))

			if (reference.extendedName !== undefined) {
				out.push(...nameRecords(reference.extendedName))
			}

			out.push(record(0x30, concat(sized(latin1(reference.libid)), u32(0), u16(0), new Uint8Array(16), u32(0))))

			break
	}

	return out
}

export function streamNameOf(module: FixtureModule): string {
	return module.streamName ?? module.name
}

export function moduleRecords(module: FixtureModule): DirRecord[] {
	const streamName = streamNameOf(module)
	const out: DirRecord[] = [record(0x19, module.nameBytes ?? latin1(module.name))]

	if (module.nameUnicode !== false) {
		out.push(record(0x47, utf16le(module.nameUnicode ?? module.name)))
	}

	out.push(
		record(0x1a, latin1(streamName)),
		record(0x32, utf16le(streamName)),
		record(0x1c, latin1(module.docString ?? "")),
		record(0x48, utf16le(module.docString ?? "")),
		record(0x31, u32(module.textOffset ?? module.performanceCache?.length ?? 0)),
		record(0x1e, u32(module.helpContext ?? 0)),
		record(0x2c, u16(0xffff)),
		record(module.kind === "standard" ? 0x21 : 0x22)
	)

	if (module.readOnly === true) {
		out.push(record(0x25))
	}

	if (module.private === true) {
		out.push(record(0x28))
	}

	out.push(record(0x2b))

	return out
}

// The project information records up to and including PROJECTCONSTANTS.
export function informationRecords(project: Omit<FixtureProject, "modules">): DirRecord[] {
	const out: DirRecord[] = [record(0x01, u32(project.sysKind ?? 1))]

	if (project.compatVersion !== false) {
		out.push(record(0x4a, u32(project.compatVersion ?? 0x9e)))
	}

	out.push(
		record(0x02, u32(project.lcid ?? 0x409)),
		record(0x14, u32(0x409)),
		record(0x03, u16(project.codepage ?? 1252)),
		record(0x04, latin1(project.name ?? "VBAProject")),
		record(0x05, latin1(project.docString ?? "")),
		record(0x40, utf16le(project.docString ?? "")),
		record(0x06, latin1(project.helpFile ?? "")),
		// HelpFile2: the same MBCS bytes again, not UTF-16.
		record(0x3d, latin1(project.helpFile ?? "")),
		record(0x07, u32(project.helpContext ?? 0)),
		record(0x08, u32(0)),
		// PROJECTVERSION: Reserved (the size field) 4, VersionMajor u32, VersionMinor u16.
		record(0x09, concat(u32(project.versionMajor ?? 0x5e1c7a12), u16(project.versionMinor ?? 7)), 4),
		record(0x0c, latin1(project.constants ?? "")),
		record(0x3c, utf16le(project.constants ?? ""))
	)

	return out
}

// Every record of the dir stream, in order.
export function dirRecords(project: FixtureProject, moduleCount = project.modules.length): DirRecord[] {
	return [
		...informationRecords(project),
		...(project.references ?? []).flatMap(referenceRecords),
		record(0x0f, u16(moduleCount)),
		record(0x13, u16(0xffff)),
		...project.modules.flatMap(moduleRecords),
		record(0x10)
	]
}

// [MS-OVBA] §2.4.3.2 data encryption, as hex text (CMG, DPB, GC).
export function encryptProjectData(data: Uint8Array, projectKey = 0x55, seed = 0x07): string {
	const versionEnc = seed ^ 2
	const projKeyEnc = seed ^ projectKey
	const out = [seed, versionEnc, projKeyEnc]
	let unencryptedByte1 = projectKey
	let encryptedByte1 = projKeyEnc
	let encryptedByte2 = versionEnc

	const push = (byte: number): void => {
		const byteEnc = byte ^ ((encryptedByte2 + unencryptedByte1) & 0xff)

		out.push(byteEnc)
		encryptedByte2 = encryptedByte1
		encryptedByte1 = byteEnc
		unencryptedByte1 = byte
	}

	for (let i = 0; i < (seed & 6) / 2; i++) {
		push(0x2a)
	}

	for (const byte of u32(data.length)) {
		push(byte)
	}

	for (const byte of data) {
		push(byte)
	}

	return out.map(byte => byte.toString(16).toUpperCase().padStart(2, "0")).join("")
}

const PROPERTY_KEYS = { standard: "Module", document: "Document", class: "Class", form: "BaseClass" } as const

export function projectLines(project: FixtureProject): string[] {
	const lines = ['ID="{00000000-0000-0000-0000-000000000000}"']

	for (const module of project.modules) {
		lines.push(`${PROPERTY_KEYS[module.kind]}=${module.name}${module.kind === "document" ? "/&H00000000" : ""}`)
	}

	lines.push(
		`Name="${project.name ?? "VBAProject"}"`,
		'HelpContextID="0"',
		'VersionCompatible32="393222000"',
		`CMG="${encryptProjectData(u32(0))}"`,
		`DPB="${encryptProjectData(project.password ?? Uint8Array.of(0))}"`,
		`GC="${encryptProjectData(Uint8Array.of(project.visibility ?? 0xff))}"`,
		"",
		"[Host Extender Info]",
		"&H00000001={3832D640-CF90-11CF-8E43-00A0C911005A};VBE;&H00000000",
		"",
		"[Workspace]"
	)

	return lines
}

// The streams of a project by path, the dir stream compressed from `dir` when given (raw dir bytes, for hostile
// fixtures).
export function projectStreams(project: FixtureProject, dir?: Uint8Array): Map<string, Uint8Array> {
	const streams = new Map<string, Uint8Array>([
		["PROJECT", latin1((project.projectLines ?? projectLines(project)).join("\r\n"))],
		["VBA/dir", ovbaCompress(dir ?? encodeDir(dirRecords(project)))],
		["VBA/_VBA_PROJECT", Uint8Array.of(0xcc, 0x61, 0xff, 0xff, 0x00, 0x00, 0x00)]
	])

	for (const module of project.modules) {
		const source = module.sourceBytes ?? latin1(module.source ?? "")

		streams.set(`VBA/${streamNameOf(module)}`, concat(module.performanceCache ?? new Uint8Array(0), ovbaCompress(source)))
	}

	return streams
}

export function memorySource(streams: ReadonlyMap<string, Uint8Array>): MacroSource {
	return {
		container: "ooxml",
		projectDigest: "",
		paths: [...streams.keys()],
		read: path => Promise.resolve(streams.get(path)),
		signatures: []
	}
}

// The project as a vbaProject.bin compound file.
export function vbaProjectBin(streams: ReadonlyMap<string, Uint8Array>): Promise<Uint8Array> {
	const entries: CfbWriteEntry[] = [...streams].map(([path, bytes]) => ({ path: path.split("/"), bytes }))

	return cfbBytes(entries)
}

// A MacroSource over a compound file whose root is the project root (the OOXML vbaProject part).
export async function cfbSource(bytes: Uint8Array): Promise<MacroSource> {
	const cfb = await CfbFile.open(bytesSource(bytes))

	return {
		container: "ooxml",
		projectDigest: "",
		paths: [],
		read: async path => {
			const entry = cfb.entry(path.split("/"))

			return entry === undefined || entry.kind !== "stream" ? undefined : cfb.read(entry)
		},
		signatures: []
	}
}
