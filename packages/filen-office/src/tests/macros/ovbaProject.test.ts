import { describe, expect, it } from "vitest"
import { MACRO_PROJECT_LIMITS } from "../../core/macros/limits"
import { OvbaDecompressBudget, OvbaError, type OvbaErrorKind } from "../../core/macros/ovba/decompress"
import { DIR_RECORD, parseDir } from "../../core/macros/ovba/dir"
import { moduleKind, ovbaMacroProject, readModuleStream, readOvbaProject, splitAttributes } from "../../core/macros/ovba/modules"
import { decryptProjectData, parseProjectStream } from "../../core/macros/ovba/project"
import type { MacroProject, MacroProjectReadable } from "../../core/macros/types"
import { ovbaCompress, ovbaStore } from "./fixtures/ovbaCompress"
import {
	cfbSource,
	concat,
	dirRecords,
	encodeDir,
	encryptProjectData,
	informationRecords,
	latin1,
	memorySource,
	moduleRecords,
	projectStreams,
	record,
	u16,
	u32,
	utf16le,
	vbaProjectBin,
	type DirRecord,
	type FixtureProject
} from "./fixtures/project"

const SIMPLE: FixtureProject = {
	modules: [
		{ name: "ThisWorkbook", kind: "document", source: 'Attribute VB_Name = "ThisWorkbook"\r\nOption Explicit\r\n' },
		{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    MsgBox "Hi"\r\nEnd Sub\r\n' }
	]
}

function failure(run: () => unknown): { kind: OvbaErrorKind; message: string } | undefined {
	try {
		run()
	} catch (error) {
		if (error instanceof OvbaError) {
			return { kind: error.kind, message: error.message }
		}

		throw error
	}

	return undefined
}

function dirFailure(records: readonly DirRecord[]): OvbaErrorKind | undefined {
	return failure(() => parseDir(encodeDir(records)))?.kind
}

async function read(project: FixtureProject, streams = projectStreams(project)): Promise<MacroProject> {
	return ovbaMacroProject("ooxml", await readOvbaProject(memorySource(streams)))
}

function readable(project: MacroProject): MacroProjectReadable {
	if (!project.readable) {
		throw new Error(`unreadable: ${project.reason}`)
	}

	return project
}

// The records of SIMPLE with `change` applied to the list.
function edited(change: (records: DirRecord[]) => void, project: FixtureProject = SIMPLE): DirRecord[] {
	const records = dirRecords(project)

	change(records)

	return records
}

function indexOf(records: readonly DirRecord[], id: number, nth = 0): number {
	let seen = 0

	for (let i = 0; i < records.length; i++) {
		if (records[i]!.id === id && seen++ === nth) {
			return i
		}
	}

	throw new Error(`no record ${id}`)
}

describe("OVBA dir stream", () => {
	it("reads the help file path from its MBCS record, whatever the repeated one holds", async () => {
		// The sample path of the spec's Project Information Example, 27 bytes.
		const helpFile = "c:\\example path\\example.hlp"
		const project: FixtureProject = { ...SIMPLE, helpFile }
		const records = dirRecords(project)
		const at = records.findIndex(entry => entry.id === 0x3d)
		const parsed = (dir: readonly DirRecord[]): string => parseDir(encodeDir(dir)).helpFile

		expect(records[at]?.payload).toHaveLength(27)
		expect(parsed(records)).toBe(helpFile)
		// The second record may be missing or differ.
		expect(parsed(records.toSpliced(at, 1))).toBe(helpFile)
		expect(parsed(records.toSpliced(at, 1, record(0x3d, utf16le("other"))))).toBe(helpFile)
		expect(parsed(records.toSpliced(at, 1, record(0x3d)))).toBe(helpFile)
		// The path is decoded with the project's code page.
		expect(parsed(dirRecords({ ...SIMPLE, codepage: 1251, helpFile: "\xd1.hlp" }))).toBe("С.hlp")

		const result = await readOvbaProject(memorySource(projectStreams(project)))

		expect(readable(ovbaMacroProject("ooxml", result)).modules).toHaveLength(2)
		expect(result.ok && result.project.dir.helpFile).toBe(helpFile)
	})

	it("reads every record id of the spec", () => {
		const project: FixtureProject = {
			name: "Hostile",
			codepage: 1252,
			sysKind: 3,
			compatVersion: 0xa1,
			lcid: 0x409,
			docString: "Project doc",
			helpFile: "help.chm",
			helpContext: 42,
			versionMajor: 0x12345678,
			versionMinor: 9,
			constants: "DEBUG = 1",
			references: [
				{
					kind: "registered",
					name: "stdole",
					libid: "*\\G{00020430-0000-0000-C000-000000000046}#2.0#0#stdole2.tlb#OLE Automation"
				},
				{ kind: "registered", name: "NoUnicode", nameUnicode: false, libid: "*\\Gx" },
				{ kind: "project", name: "Other", libid: "*\\CC:\\other.xlam", relative: "*\\Cother.xlam" },
				{ kind: "project", libid: "*\\CUnnamed.xlam" },
				{
					kind: "control",
					name: "MSForms",
					libid: "*\\G{0D452EE1}#2.0#0#FM20.DLL",
					original: "*\\G{0D452EE1}",
					extendedName: "MSForms"
				},
				{ kind: "control", libid: "*\\G{AAAA}" }
			],
			modules: [
				{ name: "ThisWorkbook", kind: "document", docString: "Doc", helpContext: 7, source: "" },
				{
					name: "Module1",
					streamName: "Mod1Stream",
					kind: "standard",
					readOnly: true,
					private: true,
					source: "Sub A()\r\nEnd Sub\r\n"
				},
				{ name: "Class1", kind: "class", readOnly: true, source: "" },
				{ name: "Form1", kind: "form", private: true, source: "" }
			]
		}
		const records = dirRecords(project)
		const dir = parseDir(encodeDir(records))
		const ids = new Set(records.map(entry => entry.id))

		// The fixture uses every id the reader knows.
		expect([...ids].sort((a, b) => a - b)).toEqual(Object.values(DIR_RECORD).sort((a, b) => a - b))
		expect(dir).toMatchObject({
			sysKind: 3,
			compatVersion: 0xa1,
			lcid: 0x409,
			lcidInvoke: 0x409,
			codepage: 1252,
			name: "Hostile",
			docString: "Project doc",
			helpFile: "help.chm",
			helpContext: 42,
			libFlags: 0,
			versionMajor: 0x12345678,
			versionMinor: 9,
			constants: "DEBUG = 1"
		})
		expect(dir.references).toEqual([
			{ kind: "registered", name: "stdole", libid: "*\\G{00020430-0000-0000-C000-000000000046}#2.0#0#stdole2.tlb#OLE Automation" },
			{ kind: "registered", name: "NoUnicode", libid: "*\\Gx" },
			{ kind: "project", name: "Other", libid: "*\\CC:\\other.xlam" },
			{ kind: "project", name: undefined, libid: "*\\CUnnamed.xlam" },
			{ kind: "control", name: "MSForms", libid: "*\\G{0D452EE1}#2.0#0#FM20.DLL" },
			{ kind: "control", name: undefined, libid: "*\\G{AAAA}" }
		])
		expect(dir.modules).toEqual([
			{
				name: "ThisWorkbook",
				streamName: "ThisWorkbook",
				docString: "Doc",
				textOffset: 0,
				helpContext: 7,
				procedural: false,
				readOnly: false,
				private: false
			},
			{
				name: "Module1",
				streamName: "Mod1Stream",
				docString: "",
				textOffset: 0,
				helpContext: 0,
				procedural: true,
				readOnly: true,
				private: true
			},
			{
				name: "Class1",
				streamName: "Class1",
				docString: "",
				textOffset: 0,
				helpContext: 0,
				procedural: false,
				readOnly: true,
				private: false
			},
			{
				name: "Form1",
				streamName: "Form1",
				docString: "",
				textOffset: 0,
				helpContext: 0,
				procedural: false,
				readOnly: false,
				private: true
			}
		])
	})

	it("reads the whole project from a compound file, module kinds and flags included", async () => {
		const project: FixtureProject = {
			references: [{ kind: "project", name: "Lib", libid: "*\\CLib.xlam" }],
			modules: [
				...SIMPLE.modules,
				{ name: "Class1", kind: "class", source: "Public X\r\n" },
				{ name: "Form1", kind: "form", private: true, readOnly: true, source: "" }
			]
		}
		const source = await cfbSource(await vbaProjectBin(projectStreams(project)))
		const result = readable(ovbaMacroProject("ooxml", await readOvbaProject(source), { stomped: new Set(["Module1"]) }))

		expect(result).toMatchObject({ container: "ooxml", language: "vba", name: "VBAProject", codepage: 1252, lockedForViewing: false })
		expect(result.projectReferences).toEqual(["Lib"])
		expect(result.modules.map(module => [module.name, module.kind, module.hidden, module.readOnly, module.stomped])).toEqual([
			["ThisWorkbook", "document", false, false, false],
			["Module1", "standard", false, false, true],
			["Class1", "class", false, false, false],
			["Form1", "form", true, true, false]
		])
		expect(result.modules[1]!.source).toBe('Sub Hello()\r\n    MsgBox "Hi"\r\nEnd Sub\r\n')
		expect(result.modules[1]!.attributes).toEqual([{ name: "VB_Name", value: "Module1", member: undefined }])
	})

	it("reads COMPATVERSION in place: right after SYSKIND, and only there", () => {
		expect(parseDir(encodeDir(dirRecords(SIMPLE))).compatVersion).toBe(0x9e)
		expect(parseDir(encodeDir(dirRecords({ ...SIMPLE, compatVersion: false }))).compatVersion).toBeUndefined()

		const compat = record(DIR_RECORD.compatVersion, u32(1))

		// After LCID, among the references, among a module's records, before the terminator, and twice.
		const misplaced = [
			edited(records => records.splice(indexOf(records, DIR_RECORD.lcid) + 1, 0, compat)),
			edited(records => records.splice(indexOf(records, DIR_RECORD.modules), 0, compat)),
			edited(records => records.splice(indexOf(records, DIR_RECORD.moduleOffset), 0, compat)),
			edited(records => records.splice(records.length - 1, 0, compat)),
			edited(records => records.splice(1, 0, compat))
		]

		for (const records of misplaced) {
			expect(dirFailure(records)).toBe("corrupt")
		}

		// Before SYSKIND.
		expect(dirFailure([compat, ...dirRecords({ ...SIMPLE, compatVersion: false })])).toBe("corrupt")
	})

	it("fails closed on an unknown record id anywhere, and the project is unreadable", async () => {
		const unknownIds = [0x00, 0x0a, 0x0b, 0x11, 0x12, 0x15, 0x17, 0x18, 0x1b, 0x1d, 0x20, 0x4b, 0xffff]
		const places = [
			DIR_RECORD.lcid,
			DIR_RECORD.name,
			DIR_RECORD.modules,
			DIR_RECORD.cookie,
			DIR_RECORD.moduleName,
			DIR_RECORD.moduleProcedural,
			DIR_RECORD.terminator
		]

		for (const id of unknownIds) {
			for (const place of places) {
				const records = edited(list => list.splice(indexOf(list, place), 0, record(id, u32(0))))

				expect(failure(() => parseDir(encodeDir(records)))).toEqual({
					kind: "corrupt",
					message: expect.stringMatching(/unknown record/) as unknown
				})
			}
		}

		// After the terminator, too: nothing is skipped.
		expect(dirFailure([...dirRecords(SIMPLE), record(0x99)])).toBe("corrupt")

		const streams = projectStreams(
			SIMPLE,
			encodeDir(edited(list => list.splice(indexOf(list, DIR_RECORD.moduleName, 1), 0, record(0x77, u32(0)))))
		)
		const result = await read(SIMPLE, streams)

		expect(result.readable).toBe(false)
		expect(result).toMatchObject({
			container: "ooxml",
			language: "vba",
			reason: expect.stringMatching(/unknown record 0x77/) as unknown
		})
	})

	it("refuses a known record out of order", () => {
		// A module record among the references, a reference among the modules, a project record inside a module, two
		// terminators, a missing COOKIE.
		expect(
			dirFailure(edited(records => records.splice(indexOf(records, DIR_RECORD.modules), 0, record(DIR_RECORD.moduleOffset, u32(0)))))
		).toBe("corrupt")
		expect(
			dirFailure(
				edited(records =>
					records.splice(indexOf(records, DIR_RECORD.moduleName), 0, record(DIR_RECORD.referenceRegistered, u32(0)))
				)
			)
		).toBe("corrupt")
		expect(
			dirFailure(edited(records => records.splice(indexOf(records, DIR_RECORD.moduleOffset), 0, record(DIR_RECORD.lcid, u32(0)))))
		).toBe("corrupt")
		expect(dirFailure([...dirRecords(SIMPLE), record(DIR_RECORD.terminator)])).toBe("corrupt")
		expect(dirFailure(edited(records => records.splice(indexOf(records, DIR_RECORD.cookie), 1)))).toBe("corrupt")
		// A name record with no reference after it.
		expect(
			dirFailure(
				edited(records => records.splice(indexOf(records, DIR_RECORD.modules), 0, record(DIR_RECORD.referenceName, latin1("x"))))
			)
		).toBe("corrupt")
		// REFERENCEORIGINAL not followed by REFERENCECONTROL.
		expect(
			dirFailure(
				edited(records =>
					records.splice(
						indexOf(records, DIR_RECORD.modules),
						0,
						record(DIR_RECORD.referenceOriginal, latin1("x")),
						record(DIR_RECORD.referenceRegistered, concat(u32(1), latin1("x"), u32(0), u16(0)))
					)
				)
			)
		).toBe("corrupt")
	})

	it("refuses size lies", () => {
		const full = dirRecords(SIMPLE)
		const bytes = encodeDir(full)

		// A record whose size runs past the stream.
		expect(
			dirFailure(
				edited(records => (records[indexOf(records, DIR_RECORD.name)] = record(DIR_RECORD.name, latin1("VBAProject"), 0x7fffffff)))
			)
		).toBe("corrupt")
		expect(
			dirFailure(
				edited(records => (records[indexOf(records, DIR_RECORD.name)] = record(DIR_RECORD.name, latin1("VBAProject"), 0xffffffff)))
			)
		).toBe("corrupt")
		// Fixed-size records with another size.
		expect(dirFailure(edited(records => (records[0] = record(DIR_RECORD.sysKind, concat(u32(1), Uint8Array.of(0))))))).toBe("corrupt")
		expect(
			dirFailure(edited(records => (records[indexOf(records, DIR_RECORD.codepage)] = record(DIR_RECORD.codepage, u32(1252)))))
		).toBe("corrupt")
		expect(
			dirFailure(
				edited(records => (records[indexOf(records, DIR_RECORD.moduleProcedural)] = record(DIR_RECORD.moduleProcedural, u32(0))))
			)
		).toBe("corrupt")
		expect(
			dirFailure(edited(records => (records[indexOf(records, DIR_RECORD.terminator)] = record(DIR_RECORD.terminator, u32(0)))))
		).toBe("corrupt")
		// PROJECTVERSION's reserved size field must be 4.
		expect(
			dirFailure(
				edited(records => (records[indexOf(records, DIR_RECORD.version)] = record(DIR_RECORD.version, concat(u32(1), u16(0)), 6)))
			)
		).toBe("corrupt")
		// A reference whose inner length runs past its record, or leaves bytes over.
		expect(
			dirFailure([
				...informationRecords(SIMPLE),
				record(DIR_RECORD.referenceRegistered, concat(u32(100), latin1("x"), u32(0), u16(0))),
				...dirRecords(SIMPLE).slice(informationRecords(SIMPLE).length)
			])
		).toBe("corrupt")
		expect(
			dirFailure([
				...informationRecords(SIMPLE),
				record(DIR_RECORD.referenceRegistered, concat(u32(1), latin1("x"), u32(0), u16(0), Uint8Array.of(0))),
				...dirRecords(SIMPLE).slice(informationRecords(SIMPLE).length)
			])
		).toBe("corrupt")
		// The stream cut anywhere.
		for (let cut = 1; cut < bytes.length; cut += 7) {
			expect(failure(() => parseDir(bytes.subarray(0, bytes.length - cut)))?.kind).toBe("corrupt")
		}

		// Odd-sized Unicode.
		expect(
			dirFailure(
				edited(
					records =>
						(records[indexOf(records, DIR_RECORD.moduleNameUnicode)] = record(
							DIR_RECORD.moduleNameUnicode,
							Uint8Array.of(0x41, 0, 0x42)
						))
				)
			)
		).toBe("corrupt")
	})

	it("refuses a module count that disagrees with the modules", () => {
		expect(dirFailure(dirRecords(SIMPLE, 3))).toBe("corrupt")
		expect(dirFailure(dirRecords(SIMPLE, 1))).toBe("corrupt")
		expect(dirFailure(dirRecords(SIMPLE, 0))).toBe("corrupt")
	})

	it("caps modules at 1000, checked on the declared count", () => {
		const thousand: FixtureProject = { modules: Array.from({ length: 1000 }, (_, i) => ({ name: `M${i}`, kind: "standard" as const })) }

		expect(parseDir(encodeDir(dirRecords(thousand))).modules).toHaveLength(1000)
		expect(MACRO_PROJECT_LIMITS.modules).toBe(1000)

		// 1001 modules present, and a declared 65535 with none present: the limit, before any module is read.
		const more: FixtureProject = { modules: Array.from({ length: 1001 }, (_, i) => ({ name: `M${i}`, kind: "standard" as const })) }

		expect(dirFailure(dirRecords(more))).toBe("limit")
		expect(dirFailure(dirRecords({ modules: [] }, 0xffff))).toBe("limit")
	})

	it("caps the dir stream at 100k records", () => {
		const fixed = dirRecords({ modules: [] }).length
		const reference = record(DIR_RECORD.referenceRegistered, concat(u32(1), latin1("x"), u32(0), u16(0)))
		const withReferences = (count: number): DirRecord[] => {
			const information = informationRecords({})

			return [
				...information,
				...Array.from({ length: count }, () => reference),
				...dirRecords({ modules: [] }).slice(information.length)
			]
		}

		expect(MACRO_PROJECT_LIMITS.dirRecords).toBe(100_000)
		expect(parseDir(encodeDir(withReferences(100_000 - fixed))).references).toHaveLength(100_000 - fixed)
		expect(dirFailure(withReferences(100_001 - fixed))).toBe("limit")
	})

	it("refuses bad module names and stream names", () => {
		const one = (module: FixtureProject["modules"][number]): OvbaErrorKind | undefined => dirFailure(dirRecords({ modules: [module] }))

		expect(one({ name: "", nameUnicode: false, kind: "standard" })).toBe("corrupt")
		expect(one({ name: "x".repeat(256), kind: "standard" })).toBe("limit")
		expect(one({ name: "x".repeat(255), streamName: "s", kind: "standard" })).toBeUndefined()

		for (const streamName of ["../dir", "a/b", "a\\b", "a:b", "a!b", "a\u0000b"]) {
			expect(one({ name: "M", streamName, kind: "standard" })).toBe("corrupt")
		}

		// Two modules with one name (case-insensitively) or one stream.
		expect(
			dirFailure(
				dirRecords({
					modules: [
						{ name: "Module1", kind: "standard" },
						{ name: "MODULE1", streamName: "Other", kind: "standard" }
					]
				})
			)
		).toBe("corrupt")
		expect(
			dirFailure(
				dirRecords({
					modules: [
						{ name: "A", streamName: "S", kind: "standard" },
						{ name: "B", streamName: "s", kind: "standard" }
					]
				})
			)
		).toBe("corrupt")

		// Stream names the compound file resolves to one entry: it upper-cases unit by unit, so "\u017f" (long s) is
		// "S" and "\u0131" (dotless i) is "I", where toLowerCase would keep them apart.
		for (const [first, second] of [
			["s", "\u017f"],
			["mi", "m\u0131"],
			["\u0131\u0131", "II"]
		] as const) {
			expect(
				dirFailure(
					dirRecords({
						modules: [
							{ name: "A", streamName: first, kind: "standard" },
							{ name: "B", streamName: second, kind: "class" }
						]
					})
				)
			).toBe("corrupt")
		}
	})

	it("refuses a code page a VBA project is not written in", async () => {
		// Symbol turns every byte into a private-use glyph; ISO-2022-JP escapes swallow the text after them; UTF-16
		// and OEM code pages are not project code pages either.
		for (const codepage of [42, 50220, 1200, 65001, 437, 0, 0xffff]) {
			expect(dirFailure(dirRecords({ ...SIMPLE, codepage }))).toBe("corrupt")
			expect((await read({ ...SIMPLE, codepage })).readable).toBe(false)
		}

		for (const codepage of [874, 932, 936, 949, 950, 1250, 1252, 1258, 10000, 10008]) {
			expect(dirFailure(dirRecords({ ...SIMPLE, codepage }))).toBeUndefined()
		}
	})

	it("decodes names with the project code page, and prefers NAMEUNICODE", () => {
		// "Модуль1" in Windows-1251.
		const cyrillic = Uint8Array.of(0xcc, 0xee, 0xe4, 0xf3, 0xeb, 0xfc, 0x31)
		// "模块1" in GBK (code page 936).
		const chinese = Uint8Array.of(0xc4, 0xa3, 0xbf, 0xe9, 0x31)

		expect(
			parseDir(
				encodeDir(
					dirRecords({
						codepage: 1251,
						modules: [{ name: "x", nameBytes: cyrillic, nameUnicode: false, streamName: "S", kind: "standard" }]
					})
				)
			).modules[0]!.name
		).toBe("Модуль1")
		expect(
			parseDir(
				encodeDir(
					dirRecords({
						codepage: 936,
						modules: [{ name: "x", nameBytes: chinese, nameUnicode: false, streamName: "S", kind: "standard" }]
					})
				)
			).modules[0]!.name
		).toBe("模块1")
		// The Unicode record wins over the MBCS bytes, whatever they say.
		expect(
			parseDir(
				encodeDir(
					dirRecords({
						codepage: 1251,
						modules: [{ name: "x", nameBytes: cyrillic, nameUnicode: "Ünïcødé", streamName: "S", kind: "standard" }]
					})
				)
			).modules[0]!.name
		).toBe("Ünïcødé")

		// The project name and the reference names too.
		const project = edited(records => (records[indexOf(records, DIR_RECORD.name)] = record(DIR_RECORD.name, cyrillic)), {
			codepage: 1251,
			modules: []
		})

		expect(parseDir(encodeDir(project)).name).toBe("Модуль1")
	})
})

describe("OVBA PROJECT stream", () => {
	it("round trips the data obfuscation for every seed", () => {
		for (let seed = 0; seed < 256; seed++) {
			const data = Uint8Array.from({ length: seed % 40 }, (_, i) => (i * 37 + seed) & 0xff)

			expect(decryptProjectData(encryptProjectData(data, (seed * 7) & 0xff, seed))).toEqual(data)
		}

		expect(decryptProjectData("")).toBeUndefined()
		expect(decryptProjectData("XYZ")).toBeUndefined()
		expect(decryptProjectData("0".repeat(13))).toBeUndefined()
		// Version byte other than 2.
		expect(decryptProjectData(encryptProjectData(Uint8Array.of(0)).replace(/^(..)(..)/, "$1FF"))).toBeUndefined()

		// A data length that disagrees with the text.
		const truncated = encryptProjectData(Uint8Array.of(1, 2, 3, 4))

		expect(decryptProjectData(truncated.slice(0, -2))).toBeUndefined()
	})

	it("reads DPB and GC: a password or a hidden project is locked for viewing", async () => {
		const lines = (password: Uint8Array | undefined, visibility: number): FixtureProject => ({ ...SIMPLE, password, visibility })

		expect(readable(await read(lines(undefined, 0xff))).lockedForViewing).toBe(false)

		const passwordHash = Uint8Array.from({ length: 29 }, (_, i) => (i === 0 ? 0xff : i))

		expect(readable(await read(lines(passwordHash, 0x00))).lockedForViewing).toBe(true)
		expect(readable(await read(lines(passwordHash, 0xff))).lockedForViewing).toBe(true)
		expect(readable(await read(lines(undefined, 0x00))).lockedForViewing).toBe(true)

		const stream = parseProjectStream(latin1(['DPB="NOT HEX"', 'GC="0102"'].join("\r\n")), 1252)

		expect(stream).toMatchObject({ passwordProtected: true, hidden: true, lockedForViewing: true })
		// The source of a locked project is read and shown all the same.
		expect(readable(await read(lines(passwordHash, 0x00))).modules[1]!.source).toContain("Sub Hello()")
	})

	it("reads module kinds, the name and the id, and stops at the first section", () => {
		const text = [
			'ID="{11111111-2222-3333-4444-555555555555}"',
			"Document=ThisWorkbook/&H00000000",
			"Document=Sheet1/&H00000000",
			"Module=Module1",
			"Class=Class1",
			"BaseClass=UserForm1",
			"Package={AC9F2F90-E877-11CE-9F68-00AA00574A4F}",
			'Name="My Project"',
			"",
			"[Workspace]",
			"Class=Sheet1",
			"ThisWorkbook=0, 0, 0, 0, C"
		].join("\r\n")
		const stream = parseProjectStream(latin1(text), 1252)

		expect(stream.id).toBe("{11111111-2222-3333-4444-555555555555}")
		expect(stream.name).toBe("My Project")
		expect([...stream.modules]).toEqual([
			["thisworkbook", "document"],
			["sheet1", "document"],
			["module1", "standard"],
			["class1", "class"],
			["userform1", "form"]
		])
		expect(stream.lockedForViewing).toBe(false)
		// One module with two kinds is corrupt.
		expect(failure(() => parseProjectStream(latin1("Document=A/&H0\r\nClass=a"), 1252))?.kind).toBe("corrupt")
		expect(failure(() => parseProjectStream(new Uint8Array(MACRO_PROJECT_LIMITS.decompressedPerStream + 1), 1252))?.kind).toBe("limit")
	})

	it("lets the dir stream decide where it disagrees with PROJECT", async () => {
		const project: FixtureProject = {
			modules: [
				{ name: "ThisWorkbook", kind: "class", source: "" },
				{ name: "Module1", kind: "standard", source: "" },
				{ name: "Sheet1", kind: "class", source: "" },
				{ name: "Class1", kind: "class", source: "" }
			],
			// ThisWorkbook is not listed as a document; Module1 (procedural) is listed as a document; Sheet1 is listed
			// as a standard module; Class1 is not listed at all.
			projectLines: ["Class=ThisWorkbook", "Document=Module1/&H00000000", "Module=Sheet1"]
		}
		const result = readable(await read(project))

		expect(result.modules.map(module => [module.name, module.kind])).toEqual([
			["ThisWorkbook", "class"],
			["Module1", "standard"],
			["Sheet1", "class"],
			["Class1", "class"]
		])

		const dirModule = parseDir(encodeDir(dirRecords(SIMPLE))).modules[0]!

		expect(moduleKind(dirModule, parseProjectStream(new Uint8Array(0), 1252))).toBe("class")
	})
})

describe("OVBA module streams", () => {
	it("splits off the PerformanceCache at MODULEOFFSET and decodes the source with the code page", async () => {
		const cache = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff)
		// 'MsgBox "Привет"' in Windows-1251.
		const source = concat(latin1('Sub A()\r\nMsgBox "'), Uint8Array.of(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2), latin1('"\r\nEnd Sub\r\n'))
		const project: FixtureProject = {
			codepage: 1251,
			modules: [{ name: "Module1", kind: "standard", performanceCache: cache, sourceBytes: source }]
		}
		const streams = projectStreams(project)
		const module = readModuleStream(streams.get("VBA/Module1")!, 300, 1251, new OvbaDecompressBudget())

		expect(module.performanceCache).toEqual(cache)
		// A copy: the raw stream is not kept alive through it.
		expect(module.performanceCache.buffer).not.toBe(streams.get("VBA/Module1")!.buffer)
		expect(module.performanceCache.byteLength).toBe(module.performanceCache.buffer.byteLength)
		expect(module.sourceBytes).toEqual(source)
		expect(module.source).toBe('Sub A()\r\nMsgBox "Привет"\r\nEnd Sub\r\n')
		expect(module.attributes).toEqual([])
		expect("text" in module).toBe(false)
		expect(readable(await read(project, streams)).modules[0]!.source).toBe('Sub A()\r\nMsgBox "Привет"\r\nEnd Sub\r\n')

		const ovba = await readOvbaProject(memorySource(streams))

		if (!ovba.ok) {
			throw new Error(ovba.reason)
		}

		// The project keeps the bytes and the split source only: no second copy of the decoded text.
		expect(Object.keys(ovba.project.modules[0]!.stream).sort()).toEqual(["performanceCache", "sourceBytes"])
	})

	it("refuses MODULEOFFSET past the stream end, a missing stream and a bad _VBA_PROJECT header", async () => {
		const pastEnd: FixtureProject = { modules: [{ name: "Module1", kind: "standard", source: "x", textOffset: 1_000_000 }] }

		expect((await read(pastEnd)).readable).toBe(false)

		for (const path of ["PROJECT", "VBA/dir", "VBA/_VBA_PROJECT", "VBA/Module1"]) {
			const streams = projectStreams(SIMPLE)

			streams.delete(path)
			expect((await read(SIMPLE, streams)).readable).toBe(false)
		}

		const streams = projectStreams(SIMPLE)

		streams.set("VBA/_VBA_PROJECT", Uint8Array.of(0x00, 0x00, 0xff, 0xff, 0, 0, 0))
		expect((await read(SIMPLE, streams)).readable).toBe(false)

		// An offset that lands inside the compressed source breaks its signature byte.
		expect(
			(await read({ modules: [{ name: "Module1", kind: "standard", source: "Sub A()\r\nEnd Sub\r\n", textOffset: 1 }] })).readable
		).toBe(false)
	})

	it("caps one module's source at 4 MB and the project at its budget", async () => {
		const streams = projectStreams(SIMPLE)

		streams.set("VBA/Module1", ovbaStore(new Uint8Array(MACRO_PROJECT_LIMITS.sourcePerModule).fill(0x41)))

		expect(readable(await read(SIMPLE, streams)).modules[1]!.source).toHaveLength(MACRO_PROJECT_LIMITS.sourcePerModule)

		streams.set("VBA/Module1", ovbaStore(new Uint8Array(MACRO_PROJECT_LIMITS.sourcePerModule + 4096).fill(0x41)))
		expect(await read(SIMPLE, streams)).toMatchObject({
			readable: false,
			reason: expect.stringMatching(/more than the limit/) as unknown
		})

		// A project budget too small for every stream.
		const small = await readOvbaProject(memorySource(projectStreams(SIMPLE)), new OvbaDecompressBudget(100))

		expect(small.ok).toBe(false)
	})

	it("refuses a stream over the project-bytes cap before decompressing it", async () => {
		const streams = projectStreams(SIMPLE)

		streams.set("VBA/Module1", new Uint8Array(MACRO_PROJECT_LIMITS.projectBytes + 1))
		expect(await read(SIMPLE, streams)).toMatchObject({ readable: false, reason: "The macro project is larger than the limit" })
	})

	it("caps the raw bytes of every stream together, not each stream alone", async () => {
		const half = MACRO_PROJECT_LIMITS.projectBytes / 2
		const one: FixtureProject = {
			modules: [{ name: "Module1", kind: "standard", source: "Sub A()\r\nEnd Sub\r\n", performanceCache: new Uint8Array(half) }]
		}

		expect(readable(await read(one)).modules).toHaveLength(1)

		const two: FixtureProject = {
			modules: [
				...one.modules,
				{ name: "Module2", kind: "standard", source: "Sub B()\r\nEnd Sub\r\n", performanceCache: new Uint8Array(half) }
			]
		}

		expect(await read(two)).toMatchObject({ readable: false, reason: "The macro project is larger than the limit" })
	})

	it("passes errors other than OvbaError through", async () => {
		const source = { ...memorySource(projectStreams(SIMPLE)), read: () => Promise.reject(new TypeError("io")) }

		await expect(readOvbaProject(source)).rejects.toThrow(TypeError)
	})
})

describe("Attribute split", () => {
	it("splits off the attributes of a member with a non-ASCII name", () => {
		const text = [
			"Public Property Get Größe() As Long",
			"Attribute Größe.VB_UserMemId = 0",
			"End Property",
			"Attribute Schaltfläche.VB_VarHelpID = -1",
			"Attribute Размер.VB_UserMemId = 0"
		].join("\r\n")

		expect(splitAttributes(text)).toEqual({
			source: "Public Property Get Größe() As Long\r\nEnd Property\r\n",
			attributes: [
				{ name: "VB_UserMemId", value: "0", member: "Größe" },
				{ name: "VB_VarHelpID", value: "-1", member: "Schaltfläche" },
				{ name: "VB_UserMemId", value: "0", member: "Размер" }
			]
		})

		// The attribute's own name and a literal value stay ASCII, and a member is one whole identifier.
		for (const line of [
			"Attribute VB_Größe = 1",
			"Attribute Größe.VB_Größe = 1",
			"Attribute VB_Foo = Größe",
			"Attribute Grö ße.VB_UserMemId = 0",
			"Attribute Größe.VB_UserMemId = 0: Größe"
		]) {
			expect(splitAttributes(line)).toEqual({ source: line, attributes: [] })
		}
	})

	it("splits off the attributes of a member whose name starts with an underscore", () => {
		expect(splitAttributes("Attribute _Default.VB_UserMemId = 0\r\nAttribute _Größe.VB_UserMemId = 0\r\n")).toEqual({
			source: "",
			attributes: [
				{ name: "VB_UserMemId", value: "0", member: "_Default" },
				{ name: "VB_UserMemId", value: "0", member: "_Größe" }
			]
		})
	})

	it("splits header and member attributes off and keeps everything else verbatim", () => {
		const text = [
			'Attribute VB_Name = "Module1"',
			'Attribute VB_Base = "0{00020820-0000-0000-C000-000000000046}"',
			"Attribute VB_GlobalNameSpace = False",
			"Attribute VB_Creatable = False",
			"Attribute VB_PredeclaredId = True",
			"Attribute VB_Exposed = True",
			"Option Explicit",
			"",
			"Public Function Item(ByVal Index As Long) As Variant",
			"Attribute Item.VB_UserMemId = 0",
			'  attribute   Item.VB_Description = "Gets ""an"" item"',
			"    Item = Index",
			"End Function",
			""
		].join("\r\n")
		const { source, attributes } = splitAttributes(text)

		expect(source).toBe(
			["Option Explicit", "", "Public Function Item(ByVal Index As Long) As Variant", "    Item = Index", "End Function", ""].join(
				"\r\n"
			)
		)
		expect(attributes).toEqual([
			{ name: "VB_Name", value: "Module1", member: undefined },
			{ name: "VB_Base", value: "0{00020820-0000-0000-C000-000000000046}", member: undefined },
			{ name: "VB_GlobalNameSpace", value: "False", member: undefined },
			{ name: "VB_Creatable", value: "False", member: undefined },
			{ name: "VB_PredeclaredId", value: "True", member: undefined },
			{ name: "VB_Exposed", value: "True", member: undefined },
			{ name: "VB_UserMemId", value: "0", member: "Item" },
			{ name: "VB_Description", value: 'Gets "an" item', member: "Item" }
		])
	})

	it("keeps lines that are not attribute lines, continued lines and any line ending", () => {
		const text = [
			"Attribute Other = 1",
			"Attributes VB_Name = 1",
			"Attribute VB_Name",
			"Attribute 1VB_Name = 1",
			"x = 1 + _",
			'Attribute VB_Name = "continued"',
			"y = 2 _ ",
			"   _",
			'Attribute VB_Name = "continued twice"',
			"z = a_",
			'Attribute VB_Name = "after an identifier ending in _"'
		].join("\n")
		const { source, attributes } = splitAttributes(text)

		expect(source).toBe(text.split("\n").slice(0, 10).join("\n") + "\n")
		expect(attributes).toEqual([{ name: "VB_Name", value: "after an identifier ending in _", member: undefined }])

		// CR-only and mixed endings; the last line without one.
		expect(splitAttributes('Attribute VB_Name = "A"\rSub A()\rEnd Sub')).toEqual({
			source: "Sub A()\rEnd Sub",
			attributes: [{ name: "VB_Name", value: "A", member: undefined }]
		})
		expect(splitAttributes('Sub A()\nEnd Sub\r\nAttribute VB_Name = "A"')).toEqual({
			source: "Sub A()\nEnd Sub\r\n",
			attributes: [{ name: "VB_Name", value: "A", member: undefined }]
		})
		// An unterminated string is not an attribute value: the line stays.
		expect(splitAttributes('Attribute VB_Name = "open')).toEqual({ source: 'Attribute VB_Name = "open', attributes: [] })
		expect(splitAttributes("")).toEqual({ source: "", attributes: [] })
	})

	it("keeps a line where anything but one value and a comment follows the =", () => {
		const hiding = [
			'Attribute VB_Name = "M": Shell "calc.exe"',
			'Attribute VB_Name = "M" Shell "calc.exe"',
			"Attribute VB_Foo = 1:MsgBox 1",
			"Attribute VB_Foo = 1 : MsgBox 1",
			'Attribute VB_Foo = Shell("calc.exe")',
			"Attribute VB_Foo = 1 MsgBox",
			"Attribute VB_Foo = 1-x",
			"Attribute VB_Foo =",
			"Attribute VB_Foo = -",
			'Attribute VB_Foo = "a" "b"'
		]

		for (const line of hiding) {
			expect(splitAttributes(`${line}\r\nx = 1`)).toEqual({ source: `${line}\r\nx = 1`, attributes: [] })
		}

		// A comment after the value is fine, and so are signed and hex literals.
		expect(
			splitAttributes('Attribute VB_Name = "M" \' a comment\r\nAttribute X.VB_UserMemId = -4\r\nAttribute VB_HelpID = &H8000')
		).toEqual({
			source: "",
			attributes: [
				{ name: "VB_Name", value: "M", member: undefined },
				{ name: "VB_UserMemId", value: "-4", member: "X" },
				{ name: "VB_HelpID", value: "&H8000", member: undefined }
			]
		})
	})

	it("keeps a continued attribute line and the lines it continues", () => {
		const text = ['Attribute VB_Name = "M" _', ': Shell "calc.exe"', "Attribute VB_Foo = 1 ' comment _", "Shell 1", "End"].join("\r\n")

		expect(splitAttributes(text)).toEqual({ source: text, attributes: [] })
	})

	it("uses the lexer's blanks (no-break space, form feed) around a continuation", () => {
		for (const blank of [" ", "\f"]) {
			// A continued attribute comment swallows the next line, so neither line is split off.
			const continuedComment = `Attribute VB_Name = "x" ' c${blank}_\r\nShell "calc"\r\n`

			expect(splitAttributes(continuedComment)).toEqual({ source: continuedComment, attributes: [] })

			// A statement continued into an attribute line keeps that line.
			const continuedStatement = `x = 1 +${blank}_\r\nAttribute VB_Name = "x"\r\n`

			expect(splitAttributes(continuedStatement)).toEqual({ source: continuedStatement, attributes: [] })

			// Trailing blanks after "_".
			const trailing = `x = 1 + _${blank}${blank}\r\nAttribute VB_Name = "x"\r\n`

			expect(splitAttributes(trailing)).toEqual({ source: trailing, attributes: [] })
		}

		// Without the continuation the attribute line is still split off.
		expect(splitAttributes('x = 1 \r\nAttribute VB_Name\f= "x"\r\n')).toEqual({
			source: "x = 1 \r\n",
			attributes: [{ name: "VB_Name", value: "x", member: undefined }]
		})
	})

	it("reads a long source in linear time", () => {
		const text = `${"x = 1 _ \r\n".repeat(50_000)}${"Attribute VB_Name = 1\r\n".repeat(50_000)}${" ".repeat(1_000_000)}_`
		const started = performance.now()
		const { attributes } = splitAttributes(text)

		// The first attribute line continues the previous statement.
		expect(attributes).toHaveLength(49_999)
		expect(performance.now() - started).toBeLessThan(2000)
	})
})

describe("OVBA fixtures", () => {
	it("compress the dir stream into a real compound file the reader opens", async () => {
		const bin = await vbaProjectBin(projectStreams(SIMPLE))
		const result = readable(ovbaMacroProject("doc", await readOvbaProject(await cfbSource(bin))))

		expect(result.container).toBe("doc")
		expect(result.modules).toHaveLength(2)
		expect(moduleRecords({ name: "A", kind: "standard" }).map(entry => entry.id)).toEqual([
			0x19, 0x47, 0x1a, 0x32, 0x1c, 0x48, 0x31, 0x1e, 0x2c, 0x21, 0x2b
		])
		expect(ovbaCompress(new Uint8Array(0))).toEqual(Uint8Array.of(1))
		expect(utf16le("A")).toEqual(Uint8Array.of(0x41, 0))
	})
})
