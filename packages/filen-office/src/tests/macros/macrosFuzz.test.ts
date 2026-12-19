import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { strToU8, zipSync, zlibSync } from "fflate"
import { beforeAll, describe, expect, it } from "vitest"
import { cfbBytes } from "../../core/cfb"
import { MACRO_PROJECT_LIMITS } from "../../core/macros/limits"
import { inflateBounded, locateMacroProject } from "../../core/macros/locate"
import { derElementLength } from "../../core/macros/ovba/derBounds"
import { OvbaDecompressBudget, OvbaError, decompressContainer } from "../../core/macros/ovba/decompress"
import { ovbaMacroProject, readOvbaProject, type OvbaReadResult } from "../../core/macros/ovba/modules"
import {
	contentNormalizedData,
	formsNormalizedData,
	projectNormalizedData,
	readNormalizationInput,
	v3ContentNormalizedData
} from "../../core/macros/ovba/normalize"
import { signatureBytes, verifyMacroSignatures } from "../../core/macros/ovba/signature"
import { stompedModules } from "../../core/macros/ovba/stomping"
import type { MacroSignatureBlob, MacroSignatureFormat, MacroSignatureState, MacroSource } from "../../core/macros/types"
import { bytesSource } from "../../core/opc"
import { CORPUS_DIR } from "../corpusDir"
import { inspectMacros } from "../../dom/macros/inspect"
import { budget } from "../timing"
import { ovbaCompress } from "./fixtures/ovbaCompress"
import {
	concat,
	dirRecords,
	encodeDir,
	latin1,
	memorySource,
	projectStreams,
	record,
	u16,
	u32,
	vbaProjectBin,
	type DirRecord,
	type FixtureProject
} from "./fixtures/project"
import { certificate, macroCryptoDeps, nestedSequences, rsaKey, signatureBlob, wrapSignature, type FixtureKey } from "./fixtures/signature"

// Time-bounded mutation fuzz of the inspection parsers: containers (OOXML, .doc,
// .xls, .ppt, ODF), the dir stream record by record, stream sizes and offsets (compressed chunks, MODULEOFFSET,
// truncation, the PerformanceCache line table), and signature DER. Every mutant must end in a result (unreadable,
// invalid, unverifiable...) and never a throw, within a time bound per mutant. Each campaign runs a seeded,
// reproducible sequence of mutants until MUTANTS or its time budget, whichever comes first (at least MIN_MUTANTS);
// nightly runs raise both through the environment.
//
// Beyond "no throw", the mutants check the security properties of the outputs: decompression never passes its caps,
// a project never lists more than the module cap, a legacy or agile signature is never "valid", and a V3 signature
// is "valid" only over exactly the normalized data it was made for.

const MUTANTS = Number(process.env["FILEN_OFFICE_MACRO_FUZZ"] || "3000")
const SEED = Number(process.env["FILEN_OFFICE_MACRO_FUZZ_SEED"] || "909")
// Wall time per campaign, scaled for the machine.
const CAMPAIGN_MS = Number(process.env["FILEN_OFFICE_MACRO_FUZZ_MS"] || "4000")
// A campaign's test outlasts its wall time: the deadline, not the test timeout, ends a long campaign.
const CAMPAIGN_TIMEOUT = budget(CAMPAIGN_MS) + budget(120_000)
const MIN_MUTANTS = Math.min(MUTANTS, 150)
// Per mutant: the whole inspection of a small file. Typical is a few ms; the inspection worker's kill timer is 10 s.
const BOUND_MS = 1000
const NOW = Date.UTC(2026, 11, 17)
// The least share of each campaign's mutants that must reach the deeper parsers.
const SHARE = { dir: 0.02, sizes: 0.2, decompress: 0.1, der: 0.3, containers: 0.1, inflate: 0.2 }
const STATES: ReadonlySet<MacroSignatureState> = new Set([
	"unsigned",
	"valid",
	"weak",
	"certificateProblem",
	"invalid",
	"unverifiable",
	"notVerified"
])

class Random {
	private state: number

	constructor(seed: number) {
		this.state = seed >>> 0 || 1
	}

	next(): number {
		this.state ^= this.state << 13
		this.state ^= this.state >>> 17
		this.state ^= this.state << 5

		return this.state >>> 0
	}

	below(limit: number): number {
		return limit <= 0 ? 0 : this.next() % limit
	}

	chance(oneIn: number): boolean {
		return this.below(oneIn) === 0
	}

	pick<T>(items: readonly T[]): T {
		return items[this.below(items.length)] as T
	}
}

// --- Campaigns ---

interface Campaign {
	readonly ran: number
	// Mutants that got past the first checks into the deeper parsers (a read project, a parsed DER element...).
	readonly deep: number
	readonly slowest: number
	readonly failures: readonly string[]
}

// What a mutant ended in: a problem (a string), or an acceptable outcome that reached the deeper parsers (true) or
// was refused early (false).
type Verdict = string | boolean

// Runs `mutant` on a reproducible sequence until MUTANTS or the campaign's time budget.
async function campaign(name: string, salt: number, mutant: (random: Random) => Promise<Verdict>): Promise<Campaign> {
	const random = new Random(Math.imul(SEED, 0x9e3779b1) ^ salt)
	const deadline = performance.now() + budget(CAMPAIGN_MS)
	const failures: string[] = []
	let slowest = 0
	let deep = 0
	let ran = 0

	for (; ran < MUTANTS && (ran < MIN_MUTANTS || performance.now() < deadline); ran++) {
		const started = performance.now()
		let verdict: Verdict

		try {
			verdict = await mutant(random)
		} catch (error) {
			verdict = `threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`
		}

		slowest = Math.max(slowest, performance.now() - started)

		if (verdict === true) {
			deep++
		} else if (typeof verdict === "string" && failures.length < 20) {
			failures.push(`${name} #${String(ran)} (seed ${String(SEED)}): ${verdict}`)
		}
	}

	return { ran, deep, slowest, failures }
}

// `deepShare`: the least share of mutants that must reach the deeper parsers, so the fuzz does not only exercise the
// first checks.
function expectClean(result: Campaign, deepShare: number): void {
	expect(result.failures).toEqual([])
	expect(result.ran).toBeGreaterThanOrEqual(MIN_MUTANTS)
	expect(result.deep / result.ran).toBeGreaterThanOrEqual(deepShare)
	expect(result.slowest).toBeLessThan(budget(BOUND_MS))
}

// --- Byte mutations ---

const INTERESTING = [
	0, 1, 2, 3, 4, 6, 0x7f, 0x80, 0xff, 0x100, 0xfff, 0x1000, 0x1001, 0x7fff, 0x8000, 0xffff, 0x10000, 0x7fffffff, 0x80000000, 0xfffffffe,
	0xffffffff
]

function interesting(random: Random, near?: number): number {
	switch (random.below(4)) {
		case 0:
			return near === undefined ? random.next() : Math.max(0, near + random.below(5) - 2)
		case 1:
			return random.below(64)
		default:
			return random.pick(INTERESTING)
	}
}

function putU16(bytes: Uint8Array, at: number, value: number): void {
	if (at >= 0 && at + 2 <= bytes.length) {
		bytes[at] = value & 0xff
		bytes[at + 1] = (value >>> 8) & 0xff
	}
}

function putU32(bytes: Uint8Array, at: number, value: number): void {
	if (at >= 0 && at + 4 <= bytes.length) {
		bytes.set(u32(value >>> 0), at)
	}
}

// One to four generic edits: byte flips, interesting words, truncation, deleted, duplicated or inserted spans.
function mutateBytes(seed: Uint8Array, random: Random): Uint8Array {
	let bytes: Uint8Array = seed.slice()

	for (let count = 1 + random.below(4); count > 0; count--) {
		const at = random.below(bytes.length + 1)

		switch (random.below(8)) {
			case 0:
			case 1:
				for (let k = 1 + random.below(8); k > 0 && bytes.length > 0; k--) {
					bytes[random.below(bytes.length)] = random.next() & 0xff
				}

				break
			case 2:
				putU16(bytes, at, interesting(random))

				break
			case 3:
				putU32(bytes, at, interesting(random, bytes.length))

				break
			case 4:
				bytes = bytes.slice(0, at)

				break
			case 5: {
				const end = Math.min(bytes.length, at + 1 + random.below(64))

				bytes = concat(bytes.subarray(0, at), bytes.subarray(end))

				break
			}
			case 6: {
				const end = Math.min(bytes.length, at + 1 + random.below(256))
				const span = bytes.slice(at, end)
				const to = random.below(bytes.length + 1)

				bytes = concat(bytes.subarray(0, to), span, bytes.subarray(to))

				break
			}
			default: {
				const noise = Uint8Array.from({ length: 1 + random.below(32) }, () => random.next() & 0xff)

				bytes = concat(bytes.subarray(0, at), noise, bytes.subarray(at))
			}
		}
	}

	return bytes
}

// Compound-file edits: header counts and start sectors, DIFAT slots, FAT and directory words, truncation.
function mutateCfb(seed: Uint8Array, random: Random): Uint8Array {
	const bytes = seed.slice()
	const sectors = Math.max(1, (bytes.length >> 9) - 1)
	const value = (): number => (random.chance(2) ? random.below(sectors + 2) : interesting(random))

	for (let count = 1 + random.below(3); count > 0; count--) {
		switch (random.below(5)) {
			case 0:
				putU32(bytes, random.pick([0x28, 0x2c, 0x30, 0x3c, 0x40, 0x44, 0x48, 0x4c, 0x50]), value())

				break
			case 1:
				putU32(bytes, 0x4c + random.below(109) * 4, value())

				break
			case 2:
				// Any word of any sector: FAT, directory entries (sizes, starts, links), stream data.
				putU32(bytes, 512 + random.below((bytes.length - 512) >> 2) * 4, value())

				break
			case 3:
				return bytes.slice(0, random.below(bytes.length + 1))
			default:
				return mutateBytes(bytes, random)
		}
	}

	return bytes
}

// XML edits: generic byte edits, or tokens that probe the Basic and XLM readers (DTD subsets, linked and protected
// libraries, refused events and locations, unbalanced markup, bidi controls, a huge name).
const XML_TOKENS = [
	'<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa">]>',
	"&a;",
	'library:link="true"',
	'library:passwordprotected="true"',
	'library:readonly="true"',
	'<library:element library:name="Module1"/>',
	'<library:element library:name="../../x"/>',
	'<library:library library:name="Standard" library:link="false"/>',
	'<script:event-listener script:language="ooo:script" script:event-name="dom:load" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=application"/>',
	'script:event-name="dom:mouseover"',
	'script:event-name="form:performaction"',
	'xlink:href="vnd.sun.star.script:A.B.C?location=share"',
	'<definedName name="_xlnm.Auto_Open">Macro1!$A$1</definedName>',
	'<c r="XFD1048576"><f>EXEC("x")</f></c>',
	"</",
	"<",
	'"',
	"<![CDATA[",
	"]]>",
	"\u202e",
	"\u0000",
	`a${"A".repeat(70_000)}`
]

function mutateXml(seed: Uint8Array, random: Random): Uint8Array {
	if (random.chance(2)) {
		return mutateBytes(seed, random)
	}

	const at = random.below(seed.length + 1)

	return concat(seed.subarray(0, at), strToU8(random.pick(XML_TOKENS)), seed.subarray(at))
}

// --- Seed projects ---

const POINTER = 0x200

// A VBA 6/7 PerformanceCache whose line table has one entry per line of p-code bytes.
function pcodeCache(lines: readonly Uint8Array[]): Uint8Array {
	const head = new Uint8Array(POINTER + 0x3c)

	head.set(u32(POINTER), 0x19)

	let offset = 0
	const pcode: Uint8Array[] = []
	const entries = lines.map(bytes => {
		const entry = concat(new Uint8Array(4), u16(bytes.length), new Uint8Array(2), u32(bytes.length === 0 ? 0xffffffff : offset))

		pcode.push(bytes, new Uint8Array(bytes.length % 2))
		offset += bytes.length + (bytes.length % 2)

		return entry
	})

	return concat(head, u16(0xcafe), u16(1), u16(lines.length), ...entries, new Uint8Array(10), ...pcode)
}

function literal(value: string): Uint8Array {
	return concat(u16(value.length), latin1(value))
}

const MODULE1 = 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    MsgBox "Hi"\r\nEnd Sub\r\n'

const SIMPLE: FixtureProject = {
	modules: [
		{ name: "ThisWorkbook", kind: "document", source: 'Attribute VB_Name = "ThisWorkbook"\r\nOption Explicit\r\n' },
		{ name: "Module1", kind: "standard", source: MODULE1 }
	]
}

const RICH: FixtureProject = {
	name: "Rich",
	docString: "A project",
	helpFile: "help.chm",
	helpContext: 7,
	constants: "DEBUG = 1",
	references: [
		{
			kind: "registered",
			name: "stdole",
			libid: "*\\G{00020430-0000-0000-C000-000000000046}#2.0#0#C:\\Windows\\System32\\stdole2.tlb#OLE Automation"
		},
		{ kind: "project", name: "Other", libid: "*\\CC:\\other.xlsm", relative: "*\\Cother.xlsm" },
		{
			kind: "control",
			name: "MSForms",
			libid: "*\\G{0D452EE1-E08F-101A-852E-02608C4D0BB4}#2.0#0#FM20.DLL#Microsoft Forms 2.0 Object Library",
			original: "*\\G{0D452EE1-E08F-101A-852E-02608C4D0BB4}#2.0#0#FM20.DLL#",
			extendedName: "MSForms"
		}
	],
	modules: [
		{
			name: "ThisWorkbook",
			kind: "document",
			source: 'Attribute VB_Name = "ThisWorkbook"\r\nPrivate Sub Workbook_Open()\r\n    Module1.Hello\r\nEnd Sub\r\n'
		},
		{
			name: "Module1",
			kind: "standard",
			source: MODULE1,
			performanceCache: pcodeCache([new Uint8Array(8), concat(literal("Hi"), new Uint8Array(10)), new Uint8Array(4)]),
			docString: "The module"
		},
		{
			name: "Class1",
			kind: "class",
			source: 'Attribute VB_Name = "Class1"\r\nAttribute VB_PredeclaredId = False\r\nPublic Property Get Value() As Long\r\nAttribute Value.VB_UserMemId = 0\r\n    Value = 1\r\nEnd Property\r\n'
		},
		{ name: "UserForm1", kind: "form", source: 'Attribute VB_Name = "UserForm1"\r\n' },
		{
			name: "Hidden",
			kind: "standard",
			source: "Sub Secret()\r\nEnd Sub\r\n",
			private: true,
			readOnly: true,
			nameUnicode: "Hidd\u00e9n"
		}
	]
}

// RICH without what V3 normalization reads uncertainly (references, designer storages), so its V3 signature is valid.
const CERTAIN: FixtureProject = { ...RICH, references: [], modules: RICH.modules.filter(module => module.kind !== "form") }

const VBA7 = 0xb2

interface Seed {
	readonly fixture: FixtureProject
	readonly records: readonly DirRecord[]
	readonly streams: ReadonlyMap<string, Uint8Array>
	readonly blobs: readonly MacroSignatureBlob[]
	// What the V3 signature covers: V3 Content and Project Normalized Data.
	readonly v3Data: readonly Uint8Array[]
}

let key: FixtureKey
let seeds: Seed[]

function streamsOf(fixture: FixtureProject, version: number, dir?: Uint8Array): Map<string, Uint8Array> {
	const streams = projectStreams(fixture, dir)

	streams.set("VBA/_VBA_PROJECT", concat(u16(0x61cc), u16(version), Uint8Array.of(0, 0, 0)))

	// Each form's designer storage ([MS-OFORMS]), which the Forms and Project Normalized Data cover.
	for (const module of fixture.modules) {
		if (module.kind === "form") {
			streams.set(
				`${module.name}/\u0003VBFrame`,
				latin1(`VERSION 5.00\r\nBegin {C62A69F0-16DC-11CE-9E98-00AA00574A4F} ${module.name}\r\nEnd\r\n`)
			)
			streams.set(`${module.name}/f`, new Uint8Array(1023).fill(1))
			streams.set(`${module.name}/o`, new Uint8Array(0))
		}
	}

	return streams
}

async function readSource(source: MacroSource): Promise<OvbaReadResult & { readonly ok: true }> {
	const result = await readOvbaProject(source)

	if (!result.ok) {
		throw new Error(`a seed does not read: ${result.reason}`)
	}

	return result
}

async function makeSeed(fixture: FixtureProject, version: number): Promise<Seed> {
	const streams = streamsOf(fixture, version)
	const source = memorySource(streams)
	const input = await readNormalizationInput(source, (await readSource(source)).project)
	const content = contentNormalizedData(input).data
	const v3Data = [v3ContentNormalizedData(input).data, projectNormalizedData(input).data]
	const signed: Record<"legacy" | "agile" | "v3", readonly Uint8Array[]> = {
		legacy: [content],
		agile: [content, formsNormalizedData(input).data],
		v3: v3Data
	}
	const blobs = await Promise.all(
		(["legacy", "agile", "v3"] as const).map(async format => ({
			format,
			bytes: await signatureBlob({ format, signed: signed[format], key, certificate: certificate({ spki: key.spki }) })
		}))
	)

	return { fixture, records: dirRecords(fixture), streams, blobs, v3Data }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, k) => byte === b[k])
}

// Whether a read project normalizes to exactly what the seed's V3 signature covers.
async function sameV3Data(source: MacroSource, result: OvbaReadResult, seed: Seed): Promise<boolean> {
	if (!result.ok) {
		return false
	}

	try {
		const input = await readNormalizationInput(source, result.project)
		const data = [v3ContentNormalizedData(input).data, projectNormalizedData(input).data]

		return data.every((part, k) => equalBytes(part, seed.v3Data[k] ?? new Uint8Array(0)))
	} catch (error) {
		if (error instanceof OvbaError) {
			return false
		}

		throw error
	}
}

// Reads mutated project streams under the seed's signatures and checks every output; deep when the project reads.
async function checkProject(streams: ReadonlyMap<string, Uint8Array>, seed: Seed): Promise<Verdict> {
	const source: MacroSource = { ...memorySource(streams), signatures: seed.blobs }
	const result = await readOvbaProject(source)

	if (result.ok && result.project.modules.length > MACRO_PROJECT_LIMITS.modules) {
		return `${String(result.project.modules.length)} modules`
	}

	const project = ovbaMacroProject("ooxml", result, result.ok ? { stomped: stompedModules(result.project) } : {})

	if (!project.readable && project.reason === "") {
		return "unreadable without a reason"
	}

	if (project.readable && project.modules.some(module => (module.source?.length ?? 0) > MACRO_PROJECT_LIMITS.sourcePerModule)) {
		return "a module source over the cap"
	}

	return (await checkSignatures(source, result, seed)) ?? result.ok
}

async function checkSignatures(source: MacroSource, result: OvbaReadResult, seed: Seed): Promise<string | undefined> {
	const signature = await verifyMacroSignatures(source, result.ok ? result.project : undefined, macroCryptoDeps, { now: NOW })

	if (!STATES.has(signature.state)) {
		return `state ${signature.state}`
	}

	for (const details of signature.signatures) {
		if (!STATES.has(details.state)) {
			return `state ${details.state}`
		}

		if (details.state === "valid" && details.format !== "v3") {
			return `a ${details.format} signature called valid`
		}

		if (details.state === "valid" && !(await sameV3Data(source, result, seed))) {
			return "a V3 signature called valid over changed code"
		}
	}

	return undefined
}

beforeAll(async () => {
	key = await rsaKey()
	seeds = [await makeSeed(SIMPLE, 0xffff), await makeSeed(RICH, VBA7), await makeSeed(CERTAIN, VBA7)]
})

describe("fuzz seeds", () => {
	it("read and verify before they are mutated", async () => {
		for (const seed of seeds) {
			const source: MacroSource = { ...memorySource(seed.streams), signatures: seed.blobs }
			const result = await readSource(source)
			const signature = await verifyMacroSignatures(source, result.project, macroCryptoDeps, { now: NOW })

			// RICH's references and designer storage make its V3 reading uncertain: weak, never valid.
			expect(signature.signatures.map(details => details.state)).toEqual(["weak", "weak", seed.fixture === RICH ? "weak" : "valid"])
			expect(await checkProject(seed.streams, seed)).toBe(true)
		}
	})
})

// --- dir ---

const DIR_IDS = [
	0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x13, 0x14, 0x16, 0x19, 0x1a, 0x1c, 0x1e, 0x21,
	0x22, 0x25, 0x28, 0x2b, 0x2c, 0x2f, 0x30, 0x31, 0x32, 0x33, 0x3c, 0x3d, 0x3e, 0x40, 0x47, 0x48, 0x4a
]

function mutatePayload(payload: Uint8Array, random: Random): Uint8Array {
	const bytes = payload.slice()

	switch (random.below(4)) {
		case 0:
			putU32(bytes, random.below(Math.max(1, bytes.length - 3)), interesting(random))

			return bytes
		case 1:
			putU16(bytes, random.below(Math.max(1, bytes.length - 1)), interesting(random))

			return bytes
		case 2:
			return bytes.slice(0, random.below(bytes.length + 1))
		default:
			return mutateBytes(bytes, random)
	}
}

// Record-level edits: size lies, unknown and misplaced ids, deleted, duplicated and swapped records, payload words,
// a module count that disagrees with the modules, records past the end.
function mutateRecords(seed: readonly DirRecord[], random: Random): DirRecord[] {
	const records = [...seed]

	for (let count = 1 + random.below(3); count > 0; count--) {
		const at = random.below(records.length)
		const target = records[at] ?? record(0x10)

		switch (random.below(10)) {
			case 0:
				records[at] = record(target.id, target.payload, interesting(random, target.payload.length))

				break
			case 1:
				records[at] = record(random.chance(3) ? random.below(0x10000) : random.pick(DIR_IDS), target.payload)

				break
			case 2:
				records.splice(at, 1)

				break
			case 3:
				records.splice(random.below(records.length + 1), 0, target)

				break
			case 4: {
				const other = random.below(records.length)
				const swapped = records[other] ?? target

				records[other] = target
				records[at] = swapped

				break
			}
			case 5:
				records[at] = record(target.id, mutatePayload(target.payload, random))

				break
			case 6: {
				// PROJECTMODULES: a count that disagrees with the records that follow.
				const modules = records.findIndex(entry => entry.id === 0x0f)

				if (modules >= 0) {
					records[modules] = record(0x0f, u16(random.chance(2) ? random.pick([0, 1, 999, 1000, 1001, 0xffff]) : random.below(16)))
				}

				break
			}
			case 7:
				// Records after the terminator, or a terminator early.
				records.splice(random.below(records.length + 1), 0, record(random.pick([0x10, 0x2b, 0x4a, 0x0f, 0x13])))

				break
			case 8: {
				// MODULEOFFSET past, at or before the end of its stream.
				const offsets = records.flatMap((entry, k) => (entry.id === 0x31 ? [k] : []))

				if (offsets.length > 0) {
					records[random.pick(offsets)] = record(0x31, u32(interesting(random)))
				}

				break
			}
			default:
				records.length = random.below(records.length + 1)
		}
	}

	return records
}

describe("dir stream under mutation", () => {
	it("answers every mutant with a project or a reason, within the caps and the time bound", { timeout: CAMPAIGN_TIMEOUT }, async () => {
		const result = await campaign("dir", 1, async random => {
			const seed = random.pick(seeds)
			let dir = encodeDir(mutateRecords(seed.records, random))

			// A stream that ends inside a record.
			if (random.chance(8)) {
				dir = dir.slice(0, random.below(dir.length + 1))
			}

			return checkProject(streamsOf(seed.fixture, random.chance(2) ? VBA7 : 0xffff, dir), seed)
		})

		expectClean(result, SHARE.dir)
	})
})

// --- Sizes ---

// Compressed-container edits: chunk headers (size bits, signature bits, flag), copy tokens, truncation.
function mutateContainer(seed: Uint8Array, random: Random): Uint8Array {
	const bytes = seed.slice()
	// Chunk headers sit at 1, then after each chunk; walk the declared sizes to find them.
	const headers: number[] = []

	for (let at = 1; at + 2 <= bytes.length && headers.length < 64;) {
		headers.push(at)
		at += ((bytes[at] ?? 0) | (((bytes[at + 1] ?? 0) & 0x0f) << 8)) + 3
	}

	switch (random.below(5)) {
		case 0: {
			const at = random.pick(headers.length > 0 ? headers : [1])
			const header = (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
			const edited = random.chance(2)
				? (header & 0xf000) | random.below(0x1000)
				: random.chance(2)
					? header ^ (1 << (12 + random.below(4)))
					: random.next()

			putU16(bytes, at, edited)

			return bytes
		}
		case 1:
			bytes[0] = random.chance(2) ? 0 : random.next() & 0xff

			return bytes
		case 2:
			return bytes.slice(0, random.below(bytes.length + 1))
		default:
			return mutateBytes(bytes, random)
	}
}

// Stream edits: compressed containers, MODULEOFFSET against a stream's length, truncated or missing streams, the
// _VBA_PROJECT version, PROJECT stream lines, and PerformanceCache line-table words.
function mutateStreams(seed: Seed, random: Random): Map<string, Uint8Array> {
	const streams = new Map(seed.streams)
	const paths = [...streams.keys()]
	const modulePaths = paths.filter(path => path.startsWith("VBA/") && path !== "VBA/dir" && path !== "VBA/_VBA_PROJECT")

	for (let count = 1 + random.below(3); count > 0; count--) {
		const path = random.pick(paths)
		const bytes = streams.get(path) ?? new Uint8Array(0)

		switch (random.below(9)) {
			case 0:
			case 1:
				if (path === "VBA/dir" || modulePaths.includes(path)) {
					const offset =
						path === "VBA/dir"
							? 0
							: (seed.fixture.modules.find(module => `VBA/${module.name}` === path)?.performanceCache?.length ?? 0)

					streams.set(path, concat(bytes.subarray(0, offset), mutateContainer(bytes.subarray(offset), random)))
				}

				break
			case 2: {
				// A module whose MODULEOFFSET points elsewhere in (or past) its stream.
				const module = random.pick(seed.fixture.modules)
				const length = streams.get(`VBA/${module.name}`)?.length ?? 0
				const modules = seed.fixture.modules.map(entry =>
					entry === module
						? { ...entry, textOffset: random.chance(2) ? random.below(length + 2) : interesting(random, length) }
						: entry
				)

				streams.set("VBA/dir", ovbaCompress(encodeDir(dirRecords({ ...seed.fixture, modules }))))

				break
			}
			case 3:
				streams.set(path, bytes.slice(0, random.below(bytes.length + 1)))

				break
			case 4:
				streams.delete(path)

				break
			case 5:
				streams.set(
					"VBA/_VBA_PROJECT",
					concat(u16(random.chance(4) ? random.next() : 0x61cc), u16(interesting(random)), new Uint8Array(3))
				)

				break
			case 6: {
				// PROJECT lines: dropped, duplicated, or edited.
				const lines = new TextDecoder("latin1").decode(streams.get("PROJECT") ?? new Uint8Array(0)).split("\r\n")
				const line = random.below(lines.length)

				if (random.chance(3)) {
					lines.splice(line, 1)
				} else if (random.chance(2)) {
					lines.splice(random.below(lines.length + 1), 0, lines[line] ?? "")
				} else {
					lines[line] = random.pick([
						"Module=Missing",
						"Document=Module1/&H00000000",
						"Class=ThisWorkbook",
						"BaseClass=",
						`DPB="${"Z".repeat(1 + random.below(40))}"`,
						'CMG="0"',
						`Name="${"N".repeat(70_000)}"`,
						"[Host Extender Info]",
						"=",
						""
					])
				}

				streams.set("PROJECT", latin1(lines.join("\r\n")))

				break
			}
			case 7: {
				// The PerformanceCache line table: the pointer, the count, entry lengths and offsets.
				const module = seed.fixture.modules.find(entry => entry.performanceCache !== undefined)
				const cachePath = `VBA/${module?.name ?? ""}`
				const stream = module === undefined ? undefined : streams.get(cachePath)

				if (stream !== undefined) {
					const edited = stream.slice()
					const table = POINTER + 0x3c

					switch (random.below(4)) {
						case 0:
							putU32(edited, 0x19, interesting(random, table))

							break
						case 1:
							putU16(edited, table + 4, interesting(random))

							break
						default:
							putU32(edited, table + 6 + random.below(4) * 4, interesting(random))
					}

					streams.set(cachePath, edited)
				}

				break
			}
			default:
				streams.set(path, mutateBytes(bytes, random))
		}
	}

	return streams
}

describe("stream sizes and offsets under mutation", () => {
	it("answers every mutant with a project or a reason, within the caps and the time bound", { timeout: CAMPAIGN_TIMEOUT }, async () => {
		const result = await campaign("sizes", 2, async random => {
			const seed = random.pick(seeds)

			return checkProject(mutateStreams(seed, random), seed)
		})

		expectClean(result, SHARE.sizes)
	})

	it("decompresses mutated containers to output within the caps, or a typed error", { timeout: CAMPAIGN_TIMEOUT }, async () => {
		const plain = [
			latin1(MODULE1.repeat(40)),
			Uint8Array.from({ length: 9000 }, (_, k) => (k * 7919) & 0xff),
			new Uint8Array(20_000),
			latin1("abc".repeat(3000))
		]
		const containers = plain.map(bytes => ovbaCompress(bytes))
		const result = await campaign("decompress", 3, async random => {
			const data = mutateContainer(random.pick(containers), random)
			const streamCap = random.chance(3) ? random.below(10_000) : undefined
			const projectCap = random.chance(3) ? random.below(10_000) : undefined
			const decompressBudget = new OvbaDecompressBudget(projectCap)

			try {
				const out = decompressContainer(data, decompressBudget, streamCap === undefined ? {} : { streamCap })

				if (out.length > Math.min(streamCap ?? Infinity, projectCap ?? Infinity, MACRO_PROJECT_LIMITS.decompressedPerStream)) {
					return `${String(out.length)} bytes past the cap`
				}

				return true
			} catch (error) {
				if (!(error instanceof OvbaError)) {
					throw error
				}

				return false
			}
		})

		expectClean(result, SHARE.decompress)
	})
})

// --- DER ---

function nestedDer(depth: number): Uint8Array {
	// Above 255 bytes of content nestedSequences runs out of length forms; long-form 4-byte lengths go deeper.
	if (depth <= 120) {
		return nestedSequences(depth)
	}

	let inner: Uint8Array = new Uint8Array(0)

	for (let k = 0; k < depth; k++) {
		inner = concat(Uint8Array.of(0x30, 0x84), u32(inner.length).reverse(), inner)
	}

	return inner
}

// DER edits inside a signature blob: length forms, tags, spliced elements (extra certificates), deep nesting, wrapper
// offsets, truncation.
function mutateSignature(blob: Uint8Array, random: Random): Uint8Array {
	const der = signatureBytes(blob)

	if (der === undefined) {
		return mutateBytes(blob, random)
	}

	const start = blob.length - der.length
	const at = start + random.below(der.length)
	const bytes = blob.slice()

	switch (random.below(8)) {
		case 0: {
			// A length byte in every form: short, indefinite, long with 1 to 8 bytes.
			const form = random.pick([0x00, 0x7f, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x88, 0x89, 0xff])

			bytes[at] = form

			return form > 0x80 && form < 0x89
				? concat(bytes.subarray(0, at + 1), Uint8Array.of(0x7f, 0xff, 0xff, 0xff), bytes.subarray(at + 5))
				: bytes
		}
		case 1:
			// A tag: high tag numbers, constructed bits, end-of-contents.
			bytes[at] = random.pick([0x00, 0x1f, 0x3f, 0x30, 0x31, 0xa0, 0xa3, 0x04, 0x24, 0x03, 0x23, 0xff])

			return bytes
		case 2: {
			// An element's bytes repeated (certificates, attributes, signer infos).
			const end = Math.min(blob.length, at + 1 + random.below(2048))
			const copies = 1 + random.below(20)

			return concat(bytes.subarray(0, at), ...Array.from({ length: copies }, () => bytes.subarray(at, end)), bytes.subarray(at))
		}
		case 3:
			return wrapSignature(nestedDer(random.pick([63, 64, 65, 66, 200, 10_000])), random.chance(2))
		case 4:
			// Deep nesting spliced in place of an element.
			return concat(bytes.subarray(0, at), nestedDer(random.pick([62, 64, 65, 1000])), bytes.subarray(at))
		case 5:
			// DigSigInfoSerialized (and DigSigBlob) words: sizes and offsets.
			putU32(bytes, random.below(11) * 4, interesting(random, der.length))

			return bytes
		case 6:
			return bytes.slice(0, start + random.below(der.length + 1))
		default:
			return mutateBytes(bytes, random)
	}
}

describe("signature DER under mutation", () => {
	it("verifies every mutant to a state without a throw, never calling legacy or agile valid", { timeout: CAMPAIGN_TIMEOUT }, async () => {
		const parsed = await Promise.all(
			seeds.map(async seed => {
				const source = memorySource(seed.streams)

				return { seed, source, result: await readSource(source) }
			})
		)
		const formats: readonly MacroSignatureFormat[] = ["legacy", "agile", "v3"]
		const result = await campaign("der", 4, async random => {
			const { seed, source, result: read } = random.pick(parsed)
			const original = random.pick(seed.blobs)
			const bytes = mutateSignature(original.bytes, random)
			// A blob presented as another format.
			const format = random.chance(6) ? random.pick(formats) : original.format
			const wrapped = signatureBytes(bytes)
			const length = wrapped === undefined ? undefined : derElementLength(wrapped)

			if (wrapped !== undefined && length !== undefined && (length < 2 || length > wrapped.length)) {
				return `DER element length ${String(length)} of ${String(wrapped.length)} bytes`
			}

			// Deep: the DER is well formed enough for the CMS parser.
			return (await checkSignatures({ ...source, signatures: [{ format, bytes }] }, read, seed)) ?? length !== undefined
		})

		expectClean(result, SHARE.der)
	})
})

// --- Containers ---

// A compound-file stream to write.
interface StreamEntry {
	readonly path: readonly string[]
	readonly bytes: Uint8Array
}

type ContainerSeed =
	| { readonly kind: "zip"; readonly parts: Readonly<Record<string, Uint8Array>>; readonly project?: string }
	| { readonly kind: "cfb"; readonly entries: readonly StreamEntry[]; readonly project?: readonly string[] }

const OFFICE_DOCUMENT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
const MS_REL = "http://schemas.microsoft.com/office/2006/relationships/"
const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"

function rels(...relationships: readonly (readonly [string, string])[]): Uint8Array {
	return strToU8(
		`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships
			.map(([type, target], k) => `<Relationship Id="rId${String(k + 1)}" Type="${type}" Target="${target}"/>`)
			.join("")}</Relationships>`
	)
}

function contentTypes(...overrides: readonly (readonly [string, string])[]): Uint8Array {
	return strToU8(
		'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
			'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
			'<Default Extension="xml" ContentType="application/xml"/>' +
			'<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>' +
			overrides.map(([part, type]) => `<Override PartName="/${part}" ContentType="${type}"/>`).join("") +
			"</Types>"
	)
}

// A .ppt whose VBAInfoAtom names an ExOleObjStg holding the (zlib-compressed) project.
function pptDocument(project: Uint8Array): { readonly stream: Uint8Array; readonly editOffset: number } {
	const header = (type: number, length: number, instance = 0, version = 0): Uint8Array =>
		concat(u16((instance << 4) | version), u16(type), u32(length))
	const atom = (type: number, data: Uint8Array, instance = 0): Uint8Array => concat(header(type, data.length, instance), data)
	const container = (type: number, ...children: readonly Uint8Array[]): Uint8Array => {
		const body = concat(...children)

		return concat(header(type, body.length, 0, 0xf), body)
	}
	const storage = atom(0x1011, concat(u32(project.length), zlibSync(project)), 1)
	const vbaInfo = container(0x03ff, atom(0x0400, concat(u32(2), u32(1), u32(2))))
	const document = container(0x03e8, atom(0x03e9, new Uint8Array(40)), container(0x07d0, atom(0x0fc9, u32(0)), vbaInfo))
	const directoryOffset = document.length + storage.length
	const directory = atom(0x1772, concat(u32((2 << 20) | 1), u32(0), u32(document.length)))
	const edit = atom(0x0ff5, concat(u32(1), u32(0x03000000), u32(0), u32(directoryOffset), u32(1), u32(3), u16(1), u16(0)))

	return { stream: concat(document, storage, directory, edit), editOffset: directoryOffset + directory.length }
}

function pptCurrentUser(editOffset: number): Uint8Array {
	return concat(u16(0), u16(0x0ff6), u32(20), u32(0x14), u32(0xe391c05f), u32(editOffset), new Uint8Array(8))
}

const BASIC_LIBRARIES =
	'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE library:libraries PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "libraries.dtd">' +
	'<library:libraries xmlns:library="http://openoffice.org/2000/library" xmlns:xlink="http://www.w3.org/1999/xlink">' +
	'<library:library library:name="Standard" library:link="false"/>' +
	'<library:library library:name="Tools" xlink:href="$(INST)/share/basic/Tools/script.xlb/" xlink:type="simple" library:link="true"/>' +
	"</library:libraries>"
const BASIC_INDEX =
	'<?xml version="1.0" encoding="UTF-8"?><library:library xmlns:library="http://openoffice.org/2000/library" library:name="Standard" library:readonly="false" library:passwordprotected="false">' +
	'<library:element library:name="Module1"/></library:library>'
const BASIC_MODULE =
	'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">' +
	'<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic" script:moduleType="normal">' +
	"Sub Main\n  MsgBox &quot;Hi&quot;\nEnd Sub\n</script:module>"
const ODF_CONTENT =
	'<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
	'xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
	'xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dom="http://www.w3.org/2001/xml-events" ' +
	'xmlns:ooo="http://openoffice.org/2004/office"><office:scripts><office:event-listeners>' +
	'<script:event-listener script:language="ooo:script" script:event-name="dom:load" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document" xlink:type="simple"/>' +
	"</office:event-listeners></office:scripts><office:body>" +
	'<draw:custom-shape draw:name="Shape"><office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="dom:click" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners></draw:custom-shape>' +
	"</office:body></office:document-content>"

async function containerSeeds(): Promise<ContainerSeed[]> {
	const [simple, rich] = seeds as [Seed, Seed]
	const richBin = await vbaProjectBin(rich.streams)
	const simpleBin = await vbaProjectBin(simple.streams)
	const v3 = rich.blobs.find(blob => blob.format === "v3")?.bytes ?? new Uint8Array(0)
	const storage = (root: string, streams: ReadonlyMap<string, Uint8Array>): StreamEntry[] =>
		[...streams].map(([path, bytes]) => ({ path: [root, ...path.split("/")], bytes }))
	const signatureStream = (blob: MacroSignatureBlob): Uint8Array => {
		const der = signatureBytes(blob.bytes)

		return der === undefined ? blob.bytes : wrapSignature(der, true)
	}
	const ppt = pptDocument(simpleBin)
	const out: ContainerSeed[] = [
		{
			kind: "zip",
			project: "xl/vbaProject.bin",
			parts: {
				"[Content_Types].xml": contentTypes(
					["xl/workbook.xml", "application/vnd.ms-excel.sheet.macroEnabled.main+xml"],
					["xl/macrosheets/sheet1.xml", "application/vnd.ms-excel.macrosheet+xml"]
				),
				"_rels/.rels": rels([OFFICE_DOCUMENT, "xl/workbook.xml"]),
				"xl/workbook.xml": strToU8(
					`<workbook xmlns="${MAIN_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Macro1" sheetId="1" r:id="rId2"/></sheets>` +
						'<definedNames><definedName name="_xlnm.Auto_Open">Macro1!$A$1</definedName></definedNames></workbook>'
				),
				"xl/_rels/workbook.xml.rels": rels(
					[`${MS_REL}vbaProject`, "vbaProject.bin"],
					[`${MS_REL}xlMacrosheet`, "macrosheets/sheet1.xml"]
				),
				"xl/macrosheets/sheet1.xml": strToU8(
					`<xm:macrosheet xmlns="${MAIN_NS}" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><sheetData><row r="1"><c r="A1"><f>EXEC("calc.exe")</f></c></row><row r="2"><c r="A2"><f>HALT()</f></c></row></sheetData></xm:macrosheet>`
				),
				"xl/vbaProject.bin": richBin,
				"xl/_rels/vbaProject.bin.rels": rels([
					"http://schemas.microsoft.com/office/2020/07/relationships/vbaProjectSignatureV3",
					"sig.bin"
				]),
				"xl/sig.bin": v3
			}
		},
		{
			kind: "zip",
			project: "word/vbaProject.bin",
			parts: {
				"[Content_Types].xml": contentTypes(["word/document.xml", "application/vnd.ms-word.document.macroEnabled.main+xml"]),
				"_rels/.rels": rels([OFFICE_DOCUMENT, "word/document.xml"]),
				"word/document.xml": strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'),
				"word/_rels/document.xml.rels": rels([`${MS_REL}vbaProject`, "vbaProject.bin"]),
				"word/vbaProject.bin": simpleBin
			}
		},
		{
			kind: "cfb",
			project: ["Macros"],
			entries: [
				{ path: ["WordDocument"], bytes: latin1("main stream") },
				...storage("Macros", rich.streams),
				...rich.blobs.map((blob, k) => ({
					path: ["Macros", ["\u0005DigitalSignature", "\u0005DigitalSignatureEx", "\u0005DigitalSignatureExt"][k] ?? "x"],
					bytes: signatureStream(blob)
				}))
			]
		},
		{
			kind: "cfb",
			project: ["_VBA_PROJECT_CUR"],
			entries: [{ path: ["Workbook"], bytes: new Uint8Array(64) }, ...storage("_VBA_PROJECT_CUR", simple.streams)]
		},
		{
			kind: "cfb",
			entries: [
				{ path: ["PowerPoint Document"], bytes: ppt.stream },
				{ path: ["Current User"], bytes: pptCurrentUser(ppt.editOffset) }
			]
		},
		{
			kind: "zip",
			parts: {
				mimetype: strToU8("application/vnd.oasis.opendocument.text"),
				"content.xml": strToU8(ODF_CONTENT),
				"Basic/script-lc.xml": strToU8(BASIC_LIBRARIES),
				"Basic/Standard/script-lb.xml": strToU8(BASIC_INDEX),
				"Basic/Standard/Module1.xml": strToU8(BASIC_MODULE),
				"Scripts/python/hello.py": strToU8("print(1)"),
				"META-INF/macrosignatures.xml": strToU8("<document-signatures/>")
			}
		}
	]

	// Every corpus file with macros under 512 KB, as raw bytes (mutated as a whole).
	const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "corpus", "catalogue.json"), "utf8")) as {
		files: { path: string }[]
	}

	for (const file of catalogue.files) {
		const path = join(CORPUS_DIR, file.path)

		if (JSON.stringify(file).includes('"macros":1') && existsSync(path)) {
			const bytes = new Uint8Array(readFileSync(path))

			if (bytes.length <= 512 * 1024) {
				out.push(
					/^od[tsp]\//.test(file.path) || bytes[0] === 0x50
						? { kind: "zip", parts: { raw: bytes } }
						: { kind: "cfb", entries: [{ path: ["raw"], bytes }] }
				)
			}
		}
	}

	return out
}

function isRaw(seed: ContainerSeed): boolean {
	return seed.kind === "zip" ? "raw" in seed.parts : seed.entries[0]?.path[0] === "raw"
}

// One mutant container: an edited part (XML, a project stream, or bytes), then possibly edits of the container's own
// structure (zip bytes, compound-file sectors).
async function mutateContainerSeed(seed: ContainerSeed, random: Random): Promise<Uint8Array> {
	if (isRaw(seed)) {
		const raw = seed.kind === "zip" ? (seed.parts["raw"] ?? new Uint8Array(0)) : (seed.entries[0]?.bytes ?? new Uint8Array(0))

		return seed.kind === "cfb" && random.chance(2) ? mutateCfb(raw, random) : mutateBytes(raw, random)
	}

	const projectSeed = seeds[1] as Seed

	if (seed.kind === "zip") {
		const parts: Record<string, Uint8Array> = { ...seed.parts }
		const name = random.pick(Object.keys(parts))
		const part = parts[name] ?? new Uint8Array(0)

		if (name === seed.project) {
			parts[name] = random.chance(2) ? mutateCfb(part, random) : await vbaProjectBin(mutateStreams(projectSeed, random))
		} else {
			parts[name] = name.endsWith(".xml") || name.endsWith(".rels") ? mutateXml(part, random) : mutateBytes(part, random)
		}

		const zip = zipSync(parts, { level: random.chance(2) ? 0 : 1 })

		return random.chance(6) ? mutateBytes(zip, random) : zip
	}

	const entries = seed.entries.map(entry => ({ ...entry }))
	const at = random.below(entries.length)
	const target = entries[at]

	if (random.chance(3) && seed.project !== undefined) {
		// The project storage replaced by mutated streams.
		const root = seed.project[0] ?? ""

		return cfbBytes([
			...entries.filter(entry => entry.path[0] !== root),
			...[...mutateStreams(projectSeed, random)].map(([path, bytes]) => ({ path: [root, ...path.split("/")], bytes }))
		])
	}

	if (target !== undefined) {
		entries[at] = { ...target, bytes: mutateBytes(target.bytes, random) }
	}

	const bytes = await cfbBytes(entries)

	return random.chance(4) ? mutateCfb(bytes, random) : bytes
}

describe("containers under mutation", () => {
	it("inspect every mutant to a result without a throw, within the caps and the time bound", { timeout: CAMPAIGN_TIMEOUT }, async () => {
		const containers = await containerSeeds()

		// The structured seeds are found as built.
		for (const seed of containers.filter(entry => !isRaw(entry))) {
			const bytes = seed.kind === "zip" ? zipSync({ ...seed.parts }) : await cfbBytes(seed.entries)

			expect((await locateMacroProject(bytesSource(bytes))).kind).toBe("located")
		}

		const result = await campaign("containers", 5, async random => {
			const inspection = await inspectMacros(await mutateContainerSeed(random.pick(containers), random), {
				now: NOW,
				deps: macroCryptoDeps
			})
			const project = inspection.kind === "project" ? inspection.project : undefined
			const signature = inspection.kind === "project" ? inspection.signature : undefined

			if (project?.readable === true && project.modules.length > MACRO_PROJECT_LIMITS.modules) {
				return `${String(project.modules.length)} modules`
			}

			for (const details of signature?.signatures ?? []) {
				if (!STATES.has(details.state) || (details.state === "valid" && details.format !== "v3")) {
					return `a ${details.format} signature called ${details.state}`
				}
			}

			// Deep: the container opened and a project was found in it.
			return inspection.kind === "project"
		})

		expectClean(result, SHARE.containers)
	})

	it("inflates mutated .ppt project storage to the limit at most, or refuses it", { timeout: CAMPAIGN_TIMEOUT }, async () => {
		const project = await vbaProjectBin((seeds[1] as Seed).streams)
		const compressed = zlibSync(project)
		const result = await campaign("inflate", 6, random => {
			// Intact data against limits around its size (the cap's edge), or mutated data against any limit.
			const intact = random.chance(2)
			const limit = intact || random.chance(2) ? project.length + random.below(64) - 32 : random.below(project.length)
			const out = inflateBounded(intact ? compressed : mutateBytes(compressed, random), limit)

			if (out !== undefined && out.length > limit) {
				return Promise.resolve(`${String(out.length)} bytes past ${String(limit)}`)
			}

			if (intact && (out === undefined) !== project.length > limit) {
				return Promise.resolve(
					`limit ${String(limit)} of ${String(project.length)} bytes answered ${out === undefined ? "none" : "the data"}`
				)
			}

			return Promise.resolve(out !== undefined)
		})

		expectClean(result, SHARE.inflate)
	})
})
