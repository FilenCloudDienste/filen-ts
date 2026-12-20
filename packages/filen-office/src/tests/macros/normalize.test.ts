import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { locateMacroProject } from "../../core/macros/locate"
import { OvbaError, type OvbaErrorKind } from "../../core/macros/ovba/decompress"
import { readOvbaProject, type OvbaProject } from "../../core/macros/ovba/modules"
import {
	NORMALIZED_CAP,
	contentNormalizedData,
	formsNormalizedData,
	projectNormalizedData,
	readNormalizationInput,
	v3ContentNormalizedData,
	type OvbaNormalizationInput,
	type OvbaStorageEntry
} from "../../core/macros/ovba/normalize"
import { bytesSource } from "../../core/opc"
import { CORPUS_DIR } from "../corpusDir"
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
	utf16le,
	type FixtureProject
} from "./fixtures/project"

const REGISTERED_LIBID = "*\\G{00020430-0000-0000-C000-000000000046}#2.0#0#C:\\Windows\\System32\\stdole2.tlb#OLE Automation"
const PROJECT_LIBID = "*\\CC:\\x.xlsm"
const PROJECT_RELATIVE = "*\\Cx.xlsm"
const CONTROL_LIBID = "*\\G{0D452EE1-E08F-101A-852E-02608C4D0BB4}#2.0#0#FM20.DLL#MSForms"

const CLASS_SOURCE = [
	'Attribute VB_Name = "Class1"',
	'Attribute VB_Base = "0{FCFB3D2A-A0FA-1068-A738-08002B3371B5}"',
	"Attribute VB_GlobalNameSpace = False",
	"Attribute VB_Creatable = False",
	"Attribute VB_PredeclaredId = False",
	"Attribute VB_Exposed = False",
	"Public X"
].join("\r\n")

const DOCUMENT_SOURCE = [
	'Attribute VB_Name = "ThisWorkbook"',
	'Attribute VB_Base = "0{00020820-0000-0000-C000-000000000046}"',
	"Attribute VB_GlobalNameSpace = False",
	"Attribute VB_Creatable = False",
	"Attribute VB_PredeclaredId = True",
	"Attribute VB_Exposed = True",
	"Attribute VB_TemplateDerived = False",
	"Attribute VB_Customizable = True",
	""
].join("\r\n")

const PROJECT: FixtureProject = {
	docString: "Doc",
	helpFile: "h.hlp",
	helpContext: 7,
	constants: "A=1",
	references: [
		{ kind: "registered", name: "stdole", libid: REGISTERED_LIBID },
		{ kind: "project", libid: PROJECT_LIBID, relative: PROJECT_RELATIVE },
		{ kind: "control", name: "MSForms", libid: CONTROL_LIBID, extendedName: "MSForms2" }
	],
	modules: [
		{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub A()\r\nEnd Sub\r\n' },
		{ name: "Class1", kind: "class", source: CLASS_SOURCE, readOnly: true, private: true },
		// Only VB_Name: no line is hashed, so neither is the name.
		{ name: "Empty1", kind: "standard", source: 'Attribute VB_Name = "Empty1"', nameUnicode: false },
		// Only default attributes and a final line break: the empty last line is hashed, then the MBCS name.
		{ name: "ThisWorkbook", kind: "document", source: DOCUMENT_SOURCE, nameUnicode: false }
	]
}

function ascii(text: string): Uint8Array {
	return latin1(text)
}

function sized(bytes: Uint8Array): Uint8Array {
	return concat(u32(bytes.length), bytes)
}

const LF = Uint8Array.of(0x0a)

async function readProject(
	project: FixtureProject,
	extra: ReadonlyMap<string, Uint8Array> = new Map()
): Promise<{
	streams: Map<string, Uint8Array>
	project: OvbaProject
	input: OvbaNormalizationInput
}> {
	const streams = projectStreams(project)

	for (const [path, bytes] of extra) {
		streams.set(path, bytes)
	}

	const source = memorySource(streams)
	const result = await readOvbaProject(source)

	if (!result.ok) {
		throw new Error(result.reason)
	}

	return { streams, project: result.project, input: await readNormalizationInput(source, result.project) }
}

function failure(run: () => unknown): OvbaErrorKind | undefined {
	try {
		run()
	} catch (error) {
		if (error instanceof OvbaError) {
			return error.kind
		}

		throw error
	}

	return undefined
}

function input(overrides: Partial<OvbaNormalizationInput>): OvbaNormalizationInput {
	return {
		dir: encodeDir(dirRecords({ modules: [] })),
		project: new Uint8Array(0),
		codepage: 1252,
		modules: [],
		designers: new Map(),
		...overrides
	}
}

describe("Content Normalized Data ([MS-OVBA] §2.4.2.1)", () => {
	it("hashes the project name, constants, the reference quirks and the module lines without Attribute lines", async () => {
		const { input: normalized } = await readProject(PROJECT)
		const result = contentNormalizedData(normalized)

		expect(result.uncertain).toBe(false)
		expect(result.data).toEqual(
			concat(
				ascii("VBAProject"),
				ascii("A=1"),
				// REFERENCEREGISTERED: the single byte 0x7B.
				Uint8Array.of(0x7b),
				// REFERENCEPROJECT: its fields up to the first zero byte, the low byte of SizeOfLibidAbsolute.
				Uint8Array.of(PROJECT_LIBID.length),
				// REFERENCECONTROL: nothing. Module1:
				ascii("Sub A()End Sub"),
				// Class1: every non-attribute line, without line breaks.
				ascii("Public X")
				// Empty1 and ThisWorkbook: only attribute lines and empty lines.
			)
		)
	})

	it("ignores Attribute lines in any case, and is unchanged when they change", async () => {
		const base = contentNormalizedData((await readProject(PROJECT)).input).data
		const changed = contentNormalizedData(
			(
				await readProject({
					...PROJECT,
					modules: PROJECT.modules.map(module =>
						module.name === "Class1"
							? { ...module, source: CLASS_SOURCE.replace("VB_Exposed = False", "VB_Exposed = True") }
							: module
					)
				})
			).input
		).data

		expect(changed).toEqual(base)

		const mixedCase = contentNormalizedData(
			(await readProject({ modules: [{ name: "M", kind: "standard", source: "aTTRIBUTE x\r\n attribute y\r\nZ" }] })).input
		).data

		// Only a line that starts with "attribute" is dropped; an indented one is code.
		expect(mixedCase).toEqual(concat(ascii("VBAProject"), ascii(" attribute yZ")))
	})

	it("splits lines at CR, at LF not after CR, and drops the LF of CR LF", async () => {
		const { input: normalized } = await readProject({ modules: [{ name: "M", kind: "standard", source: "A\r\n\nB\n\rC\rD" }] })

		expect(contentNormalizedData(normalized).data).toEqual(ascii("VBAProjectABCD"))
	})

	it("changes when the code changes", async () => {
		const base = contentNormalizedData((await readProject(PROJECT)).input).data
		const tampered = contentNormalizedData(
			(
				await readProject({
					...PROJECT,
					modules: PROJECT.modules.map(module =>
						module.name === "Module1" ? { ...module, source: "Sub A()\r\nShell 1\r\nEnd Sub\r\n" } : module
					)
				})
			).input
		).data

		expect(tampered).not.toEqual(base)
	})

	it("hashes modules in dir order", async () => {
		const { input: normalized } = await readProject({
			modules: [
				{ name: "Zeta", kind: "standard", source: "1" },
				{ name: "Alpha", kind: "standard", source: "2" }
			]
		})

		expect(contentNormalizedData(normalized).data).toEqual(ascii("VBAProject12"))
	})
})

describe("V3 Content Normalized Data ([MS-OVBA] §2.4.2.5)", () => {
	const projectRecords = concat(
		u16(0x01),
		u32(4),
		concat(u16(0x02), u32(4), u32(0x409)),
		concat(u16(0x14), u32(4), u32(0x409)),
		// PROJECTCODEPAGE: Id and Size only.
		concat(u16(0x03), u32(2)),
		concat(u16(0x04), u32(10), ascii("VBAProject")),
		// PROJECTDOCSTRING and PROJECTHELPFILEPATH: ids and sizes, never the strings.
		concat(u16(0x05), u32(3), u16(0x40), u32(6)),
		concat(u16(0x06), u32(5), u16(0x3d), u32(10)),
		// PROJECTHELPCONTEXT: Id and Size only.
		concat(u16(0x07), u32(4)),
		concat(u16(0x08), u32(4), u32(0)),
		// PROJECTVERSION: Id, Reserved, VersionMajor, VersionMinor.
		concat(u16(0x09), u32(4), u32(0x5e1c7a12), u16(7)),
		concat(u16(0x0c), u32(3), ascii("A=1"), u16(0x3c), u32(6), utf16le("A=1"))
	)

	const references = concat(
		concat(u16(0x16), u32(6), ascii("stdole"), u16(0x3e), u32(12), utf16le("stdole")),
		concat(u16(0x0d), sized(ascii(REGISTERED_LIBID)), u32(0), u16(0)),
		concat(u16(0x0e), sized(ascii(PROJECT_LIBID)), sized(ascii(PROJECT_RELATIVE)), u32(1), u16(0)),
		concat(u16(0x16), u32(7), ascii("MSForms"), u16(0x3e), u32(14), utf16le("MSForms")),
		// REFERENCECONTROL without SizeTwiddled, NameRecordExtended whole, then Reserved3 and the extended fields
		// without SizeExtended.
		concat(u16(0x2f), sized(ascii(CONTROL_LIBID)), u32(0), u16(0)),
		concat(u16(0x16), u32(8), ascii("MSForms2"), u16(0x3e), u32(16), utf16le("MSForms2")),
		concat(u16(0x30), sized(ascii(CONTROL_LIBID)), u32(0), u16(0), new Uint8Array(16), u32(0))
	)

	it("hashes the dir records the spec lists and the module lines with LF", async () => {
		const { input: normalized } = await readProject(PROJECT)
		const result = v3ContentNormalizedData(normalized)

		// No Office-signed V3 sample confirms the reading, so a mismatch cannot be called broken.
		expect(result.uncertain).toBe(true)
		expect(result.data).toEqual(
			concat(
				projectRecords,
				references,
				// PROJECTMODULES and PROJECTCOOKIE: ids and sizes.
				concat(u16(0x0f), u32(2), u16(0x13), u32(2)),
				// Module1: TypeRecord 0x21, the code lines (the empty last one too), the Unicode name.
				concat(u16(0x21), u32(0), ascii("Sub A()"), LF, ascii("End Sub"), LF, LF, utf16le("Module1"), LF),
				// Class1: ReadOnly and Private records, every non-default attribute line but VB_Name.
				concat(
					u16(0x25),
					u32(0),
					u16(0x28),
					u32(0),
					ascii('Attribute VB_Base = "0{FCFB3D2A-A0FA-1068-A738-08002B3371B5}"'),
					LF,
					ascii("Attribute VB_PredeclaredId = False"),
					LF,
					ascii("Attribute VB_Exposed = False"),
					LF,
					ascii("Public X"),
					LF,
					utf16le("Class1"),
					LF
				),
				// Empty1: TypeRecord only; no line, so no name.
				concat(u16(0x21), u32(0)),
				// ThisWorkbook: only the empty last line, then the MBCS name (no MODULENAMEUNICODE).
				concat(LF, ascii("ThisWorkbook"), LF),
				// Terminator and Reserved.
				concat(u16(0x10), u32(0))
			)
		)
	})

	it("changes with Attribute lines and dir information the legacy data ignores", async () => {
		const base = v3ContentNormalizedData((await readProject(PROJECT)).input).data
		const attribute = v3ContentNormalizedData(
			(
				await readProject({
					...PROJECT,
					modules: PROJECT.modules.map(module =>
						module.name === "Class1"
							? { ...module, source: CLASS_SOURCE.replace("VB_Exposed = False", "VB_Exposed = True") }
							: module
					)
				})
			).input
		).data
		const readOnly = v3ContentNormalizedData(
			(await readProject({ ...PROJECT, modules: PROJECT.modules.map(module => ({ ...module, readOnly: false })) })).input
		).data
		const lcid = v3ContentNormalizedData((await readProject({ ...PROJECT, lcid: 0x407 })).input).data

		expect(attribute).not.toEqual(base)
		expect(readOnly).not.toEqual(base)
		expect(lcid).not.toEqual(base)
	})

	it("takes only REFERENCEORIGINAL's own fields, and says the reading is unconfirmed", async () => {
		const { input: normalized } = await readProject({
			...PROJECT,
			references: [{ kind: "control", libid: CONTROL_LIBID, original: "*\\Gorig", extendedName: "X" }],
			modules: []
		})
		const result = v3ContentNormalizedData(normalized)

		expect(result.uncertain).toBe(true)
		expect(result.data).toEqual(
			concat(
				projectRecords,
				// Not the REFERENCECONTROL, its extended name or its extended part.
				concat(u16(0x33), u32(7), ascii("*\\Gorig")),
				concat(u16(0x0f), u32(2), u16(0x13), u32(2)),
				concat(u16(0x10), u32(0))
			)
		)
	})

	it("drops every LF of a CR LF LF run, and says so", async () => {
		const { input: normalized } = await readProject({ modules: [{ name: "M", kind: "standard", source: "A\r\n\nB" }] })
		const result = v3ContentNormalizedData(normalized)
		const tail = concat(u16(0x21), u32(0), ascii("A"), LF, ascii("B"), LF, utf16le("M"), LF, u16(0x10), u32(0))

		expect(result.uncertain).toBe(true)
		expect(result.data.subarray(result.data.length - tail.length)).toEqual(tail)
	})
})

// The PROJECT stream example of [MS-OVBA] §3.1.6, byte for byte.
const SPEC_PROJECT_STREAM = [
	'ID="{917DED54-440B-4FD1-A5C1-74ACF261E600}"',
	"Document=ThisWorkbook/&H00000000",
	"Document=Sheet1/&H00000000",
	"Package={AC9F2F90-E877-11CE-9F68-00AA00574A4F}",
	"BaseClass=UserForm1",
	'HelpFile="c:\\example path\\example.hlp"',
	'Name="VBAProject"',
	'HelpContextID="1"',
	'Description="Example VBA Project Description"',
	'VersionCompatible32="393222000"',
	'CMG="0705D8E3D8EDDBF1DBF1DBF1DBF1"',
	'DPB="0E0CD1ECDFF4E7F5E7F5E7"',
	'GC="1517CAF1D6F9D7F9D706"',
	"",
	"[Host Extender Info]",
	"&H00000001={3832D640-CF90-11CF-8E43-00A0C911005A};VBE;&H00000000",
	"",
	"[Workspace]",
	"ThisWorkbook=23, 23, 911, 280, ",
	"Sheet1=69, 69, 724, 317, C",
	"UserForm1=0, 0, 0, 0, C, 46, 46, 701, 294, Z"
].join("\r\n")

const VBFRAME = ascii("VERSION 5.00\r\nBegin {C62A69F0-16DC-11CE-9E98-00AA00574A4F} UserForm1\r\nEnd\r\n")
const DESIGNER: readonly OvbaStorageEntry[] = [
	{ kind: "stream", name: "f", bytes: new Uint8Array(1023).fill(1) },
	{ kind: "stream", name: "o", bytes: new Uint8Array(0) },
	{ kind: "storage", name: "i05", entries: [{ kind: "stream", name: "f", bytes: new Uint8Array(1024).fill(2) }] },
	{ kind: "stream", name: "\u0003VBFrame", bytes: VBFRAME }
]

// The DESIGNER storage normalized: 1023 bytes as they are, the empty stream nothing, 1024 bytes padded to 2046,
// the VBFrame stream padded to 1023.
const DESIGNER_NORMALIZED = concat(
	new Uint8Array(1023).fill(1),
	new Uint8Array(1024).fill(2),
	new Uint8Array(1022),
	VBFRAME,
	new Uint8Array(1023 - VBFRAME.length)
)

describe("Project Normalized Data ([MS-OVBA] §2.4.2.6) on the spec's PROJECT stream example", () => {
	it("hashes every property but ID, Document, CMG, DPB and GC, the designer storage first, then the host extenders", () => {
		const result = projectNormalizedData(input({ project: ascii(SPEC_PROJECT_STREAM), designers: new Map([["userform1", DESIGNER]]) }))

		expect(result.uncertain).toBe(true)
		expect(result.data).toEqual(
			concat(
				ascii("Package{AC9F2F90-E877-11CE-9F68-00AA00574A4F}"),
				DESIGNER_NORMALIZED,
				ascii("BaseClassUserForm1"),
				ascii('HelpFile"c:\\example path\\example.hlp"'),
				ascii('Name"VBAProject"'),
				ascii('HelpContextID"1"'),
				ascii('Description"Example VBA Project Description"'),
				ascii('VersionCompatible32"393222000"'),
				ascii("Host Extender Info"),
				ascii("&H00000001={3832D640-CF90-11CF-8E43-00A0C911005A};VBE;&H00000000")
			)
		)
	})

	it("ignores the Workspace section and the protection values, and changes with any other property", () => {
		const designers = new Map([["userform1", DESIGNER]])
		const base = projectNormalizedData(input({ project: ascii(SPEC_PROJECT_STREAM), designers })).data
		const same = SPEC_PROJECT_STREAM.replace("23, 23, 911", "1, 1, 1").replace('DPB="0E0CD1ECDFF4E7F5E7F5E7"', 'DPB="00"')
		const changed = SPEC_PROJECT_STREAM.replace('Name="VBAProject"', 'Name="Other"')

		expect(projectNormalizedData(input({ project: ascii(same), designers })).data).toEqual(base)
		expect(projectNormalizedData(input({ project: ascii(changed), designers })).data).not.toEqual(base)
	})

	it("refuses a BaseClass module without a designer storage", () => {
		expect(failure(() => projectNormalizedData(input({ project: ascii(SPEC_PROJECT_STREAM) })))).toBe("corrupt")
		expect(failure(() => formsNormalizedData(input({ project: ascii(SPEC_PROJECT_STREAM) })))).toBe("corrupt")
	})

	it("is empty of host extenders when the section is missing, and uncertain even without designers", () => {
		const result = projectNormalizedData(input({ project: ascii('ID="{0}"\r\nModule=Module1\r\nName="P"\r\n') }))

		expect(result.uncertain).toBe(true)
		expect(result.data).toEqual(ascii('ModuleModule1Name"P"'))
	})
})

describe("Forms Normalized Data ([MS-OVBA] §2.4.2.2)", () => {
	it("pads each designer stream to 1023 bytes, in the PROJECT stream's BaseClass order", () => {
		const other: readonly OvbaStorageEntry[] = [{ kind: "stream", name: "f", bytes: Uint8Array.of(9) }]
		const result = formsNormalizedData(
			input({
				project: ascii("BaseClass=Other\r\nBaseClass=UserForm1\r\n"),
				designers: new Map([
					["userform1", DESIGNER],
					["other", other]
				])
			})
		)

		expect(result.data).toEqual(concat(Uint8Array.of(9), new Uint8Array(1022), DESIGNER_NORMALIZED))
		expect(formsNormalizedData(input({ project: ascii('Name="P"') })).data).toEqual(new Uint8Array(0))
		// No Office-signed agile sample confirms it, designers or not.
		expect(formsNormalizedData(input({ project: ascii('Name="P"') })).uncertain).toBe(true)
	})

	it("reads the designer storage of a form module in compound-file name order", async () => {
		const extra = new Map<string, Uint8Array>([
			["UserForm1/\u0003VBFrame", VBFRAME],
			["UserForm1/i05/f", new Uint8Array(1024).fill(2)],
			["UserForm1/o", new Uint8Array(0)],
			["UserForm1/f", new Uint8Array(1023).fill(1)]
		])
		const { input: normalized } = await readProject(
			{ modules: [{ name: "UserForm1", kind: "form", source: "Option Explicit" }] },
			extra
		)

		expect(normalized.designers.get("userform1")).toEqual(DESIGNER)
		expect(formsNormalizedData(normalized).data).toEqual(DESIGNER_NORMALIZED)
		// The agile digest input is the content data followed by the forms data.
		expect(contentNormalizedData(normalized).data).toEqual(ascii("VBAProjectOption Explicit"))
	})

	it("refuses output over the cap before allocating it", () => {
		const one = Uint8Array.of(1)
		const many: OvbaStorageEntry[] = Array.from({ length: Math.floor(NORMALIZED_CAP / 1023) + 1 }, () => ({
			kind: "stream" as const,
			name: "f",
			bytes: one
		}))

		expect(failure(() => formsNormalizedData(input({ project: ascii("BaseClass=U"), designers: new Map([["u", many]]) })))).toBe(
			"limit"
		)
	})

	it("walks and builds storages nested far past the call stack", async () => {
		const depth = 20_000
		const path = `UserForm1/${Array.from({ length: depth }, () => "s").join("/")}/f`
		const { input: normalized } = await readProject(
			{ modules: [{ name: "UserForm1", kind: "form", source: "Option Explicit" }] },
			new Map([[path, Uint8Array.of(7)]])
		)

		expect(formsNormalizedData(normalized).data).toEqual(concat(Uint8Array.of(7), new Uint8Array(1022)))
		expect(projectNormalizedData(normalized).data.subarray(0, 1023)).toEqual(concat(Uint8Array.of(7), new Uint8Array(1022)))
	})

	it("refuses a second BaseClass line for the same module, whatever its case and spacing", () => {
		const designers = new Map([["userform1", DESIGNER]])

		for (const project of ["BaseClass=UserForm1\r\nBaseClass=UserForm1", "BaseClass=UserForm1\r\nbaseclass = userform1 "]) {
			expect(failure(() => formsNormalizedData(input({ project: ascii(project), designers })))).toBe("corrupt")
			expect(failure(() => projectNormalizedData(input({ project: ascii(project), designers })))).toBe("corrupt")
		}
	})

	it("trims keys and module names like the PROJECT stream parser", () => {
		const designers = new Map([["userform1", DESIGNER]])
		const result = projectNormalizedData(input({ project: ascii('BaseClass =UserForm1 \r\n ID ="{0}"\r\n'), designers }))

		expect(result.data).toEqual(concat(DESIGNER_NORMALIZED, ascii("BaseClass UserForm1 ")))
		expect(formsNormalizedData(input({ project: ascii("BaseClass= UserForm1 "), designers })).data).toEqual(DESIGNER_NORMALIZED)
	})

	it("finds each form's designer streams among many other paths", async () => {
		const names = Array.from({ length: 50 }, (_, i) => `Form${i}`)
		const extra = new Map<string, Uint8Array>()

		for (let i = 0; i < 20_000; i++) {
			extra.set(`Other${i % 100}/s${i}`, new Uint8Array(0))
		}

		for (const name of names) {
			extra.set(`${name}/f`, Uint8Array.of(1))
		}

		const { input: normalized } = await readProject(
			{ modules: names.map(name => ({ name, kind: "form" as const, source: "Option Explicit" })) },
			extra
		)

		expect(normalized.designers.size).toBe(names.length)
		expect(normalized.designers.get("form7")).toEqual([{ kind: "stream", name: "f", bytes: Uint8Array.of(1) }])
	})
})

describe("hostile dir streams", () => {
	const base = dirRecords(PROJECT)

	function withDir(dir: Uint8Array, modules = PROJECT.modules.length): OvbaNormalizationInput {
		return input({ dir, modules: Array.from({ length: modules }, () => ({ source: new Uint8Array(0) })) })
	}

	it("refuses a record among the references that is not a reference", () => {
		const records = [...base]

		records.splice(
			records.findIndex(entry => entry.id === 0x0f),
			0,
			record(0x07, u32(0))
		)

		expect(failure(() => contentNormalizedData(withDir(encodeDir(records))))).toBe("corrupt")
		expect(failure(() => v3ContentNormalizedData(withDir(encodeDir(records))))).toBe("corrupt")
	})

	it("refuses a module count that differs from the modules read", () => {
		expect(failure(() => contentNormalizedData(withDir(encodeDir(base), 3)))).toBe("corrupt")
		expect(failure(() => v3ContentNormalizedData(withDir(encodeDir(base), 5)))).toBe("corrupt")
	})

	it("refuses size lies, a cut-off stream, a malformed version record and trailing records", () => {
		const dir = encodeDir(base)
		const lie = encodeDir(base.map(entry => (entry.id === 0x04 ? record(0x04, entry.payload, 0xffffff) : entry)))
		const version = encodeDir(base.map(entry => (entry.id === 0x09 ? record(0x09, entry.payload, 6) : entry)))

		expect(failure(() => contentNormalizedData(withDir(lie)))).toBe("corrupt")
		expect(failure(() => contentNormalizedData(withDir(dir.subarray(0, dir.length - 3))))).toBe("corrupt")
		expect(failure(() => v3ContentNormalizedData(withDir(version)))).toBe("corrupt")
		expect(failure(() => v3ContentNormalizedData(withDir(concat(dir, encodeDir([record(0x10)])))))).toBe("corrupt")
	})

	it("refuses a REFERENCEORIGINAL whose REFERENCECONTROL never ends", () => {
		const records = [...base]

		records.splice(
			records.findIndex(entry => entry.id === 0x0f),
			0,
			record(0x33, ascii("*\\Gorig")),
			record(0x2f, concat(sized(ascii("x")), u32(0), u16(0)))
		)

		expect(failure(() => v3ContentNormalizedData(withDir(encodeDir(records))))).toBe("corrupt")
	})
})

// --- Corpus ---

const SIGNED = "xlsm/govuk__Self_cert_-_FT4_AHSC_and_training_of_governors_1617.xlsm"
const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "corpus", "catalogue.json"), "utf8")) as {
	files: { path: string }[]
}
const macroFiles = catalogue.files
	.filter(file => JSON.stringify(file).includes('"macros":1'))
	.map(file => file.path)
	.filter(path => existsSync(join(CORPUS_DIR, path)))

async function corpusInput(path: string): Promise<{ input: OvbaNormalizationInput; signatures: readonly Uint8Array[] } | undefined> {
	const location = await locateMacroProject(bytesSource(new Uint8Array(readFileSync(join(CORPUS_DIR, path)))))

	if (location.kind !== "located" || location.source.container === "odf") {
		return undefined
	}

	const result = await readOvbaProject(location.source)

	if (!result.ok) {
		throw new Error(`${path}: ${result.reason}`)
	}

	return {
		input: await readNormalizationInput(location.source, result.project),
		signatures: location.source.signatures.map(signature => signature.bytes)
	}
}

describe.skipIf(!existsSync(join(CORPUS_DIR, SIGNED)))("the signed corpus file", () => {
	it("signs the MD5 of its Content Normalized Data (legacy signature)", async () => {
		const read = await corpusInput(SIGNED)

		expect(read?.signatures.length).toBe(1)

		const digest = createHash("md5").update(contentNormalizedData(read!.input).data).digest()

		expect(Buffer.from(read!.signatures[0]!).indexOf(digest)).toBeGreaterThan(0)
	})
})

describe.skipIf(macroFiles.length === 0)("corpus files with macros", () => {
	it("normalize every VBA project without throwing", { timeout: 120_000 }, async () => {
		const problems: string[] = []

		for (const path of macroFiles) {
			try {
				const read = await corpusInput(path)

				if (read !== undefined) {
					contentNormalizedData(read.input)
					formsNormalizedData(read.input)
					v3ContentNormalizedData(read.input)
					projectNormalizedData(read.input)
				}
			} catch (error) {
				problems.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}

		expect(problems).toEqual([])
	})
})
