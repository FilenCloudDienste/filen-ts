import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { strToU8, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { cfbBytes } from "../../core/cfb"
import { readDocFile } from "../../core/doc/read"
import { openDocxPackage } from "../../core/docx/package"
import { NO_MACRO_FACTS, VBA_MACRO_FACTS, hasMacros, type MacroFacts } from "../../core/macros/types"
import { OdfPackage } from "../../core/odf/package"
import { bytesSource, ContentTypes, parseRelationships, type Relationships } from "../../core/opc"
import { isVbaProjectRelationship, macroFreePlan } from "../../core/opc/macroFree"
import { pptToPptx } from "../../core/ppt/toPptx"
import { openPptx } from "../../core/pptx/package"
import { XlsReadError } from "../../core/xls/errors"
import { legacyWorkbookMacroFacts, xlsToXlsx } from "../../core/xls/index"
import { xlsbToXlsx } from "../../core/xls/xlsb"
import { openXlsx } from "../../core/xlsx/package/open"
import { CORPUS_DIR } from "../corpusDir"
import { buildDoc } from "../docFixtures"
import { openSynthetic, p } from "../docxSynthetic"
import { xlsFile, xlsRecord, xlsWorkbookStream } from "../encryption/xls"
import { buildPpt, container, record } from "../pptFixtures"
import { concat, latin1, u16, u32 } from "./fixtures/project"

// What each format reader reports about a file's macros on open, before any project is parsed: the macro notice
// shows from these facts, so a reader must never miss macros the inspection would find.

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
const MS_REL = "http://schemas.microsoft.com/office/2006/relationships/"
const XLSX_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"
const WORKSHEET_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"
const MACROSHEET_TYPE = "application/vnd.ms-excel.macrosheet+xml"
const WORKSHEET = strToU8(`<worksheet xmlns="${MAIN_NS}"><sheetData/></worksheet>`)

type Rel = readonly [id: string, type: string, target: string]

function rels(entries: readonly Rel[]): Uint8Array {
	return strToU8(
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
			.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`)
			.join("")}</Relationships>`
	)
}

interface Workbook {
	readonly sheets: readonly (readonly [name: string, id: string])[]
	readonly relationships: readonly Rel[]
	readonly parts?: Record<string, Uint8Array>
	readonly overrides?: readonly (readonly [part: string, type: string])[]
	readonly names?: readonly string[]
}

function workbook(fixture: Workbook): Uint8Array {
	const names = fixture.names ?? []

	return zipSync({
		"[Content_Types].xml": strToU8(
			`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${XLSX_MAIN}"/>${(
				fixture.overrides ?? []
			)
				.map(([part, type]) => `<Override PartName="/${part}" ContentType="${type}"/>`)
				.join("")}</Types>`
		),
		"_rels/.rels": rels([["rId1", `${REL}officeDocument`, "xl/workbook.xml"]]),
		"xl/workbook.xml": strToU8(
			`<workbook xmlns="${MAIN_NS}" xmlns:r="${R_NS}"><sheets>${fixture.sheets
				.map(([name, id], k) => `<sheet name="${name}" sheetId="${String(k + 1)}" r:id="${id}"/>`)
				.join("")}</sheets>${
				names.length === 0
					? ""
					: `<definedNames>${names.map(name => `<definedName name="${name}">Sheet1!$A$1</definedName>`).join("")}</definedNames>`
			}</workbook>`
		),
		"xl/_rels/workbook.xml.rels": rels(fixture.relationships),
		...fixture.parts
	})
}

async function workbookFacts(bytes: Uint8Array): Promise<{ facts: MacroFacts; macros: boolean; variant: string }> {
	const opened = await openXlsx(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	return { facts: opened.workbook.macroFacts, macros: opened.workbook.macros, variant: opened.workbook.variant }
}

const SHEET1: Workbook = {
	sheets: [["Sheet1", "rId1"]],
	relationships: [["rId1", `${REL}worksheet`, "worksheets/sheet1.xml"]],
	parts: { "xl/worksheets/sheet1.xml": WORKSHEET },
	overrides: [["xl/worksheets/sheet1.xml", WORKSHEET_TYPE]]
}

describe("workbook macro facts", () => {
	it("reports none for a plain workbook", async () => {
		expect(await workbookFacts(workbook(SHEET1))).toEqual({ facts: NO_MACRO_FACTS, macros: false, variant: "xlsx" })
	})

	it("reports a VBA project", async () => {
		const bytes = workbook({
			...SHEET1,
			relationships: [...SHEET1.relationships, ["rId9", `${MS_REL}vbaProject`, "vbaProject.bin"]],
			parts: { ...SHEET1.parts, "xl/vbaProject.bin": new Uint8Array([0xd0, 0xcf]) }
		})

		expect(await workbookFacts(bytes)).toEqual({ facts: VBA_MACRO_FACTS, macros: true, variant: "xlsm" })
	})

	it("marks a workbook whose only macros are a macro sheet as holding macros", async () => {
		const bytes = workbook({
			sheets: [...SHEET1.sheets, ["Macro1", "rId2"]],
			relationships: [...SHEET1.relationships, ["rId2", `${MS_REL}xlMacrosheet`, "macrosheets/sheet1.xml"]],
			parts: { ...SHEET1.parts, "xl/macrosheets/sheet1.xml": strToU8(`<xm:macrosheet xmlns="${MAIN_NS}" xmlns:xm="x"/>`) },
			overrides: [...(SHEET1.overrides ?? []), ["xl/macrosheets/sheet1.xml", MACROSHEET_TYPE]]
		})

		expect(await workbookFacts(bytes)).toEqual({ facts: { ...NO_MACRO_FACTS, xlm: true }, macros: true, variant: "xlsm" })
	})

	it("finds a macro sheet related as a worksheet by its part's content type", async () => {
		const bytes = workbook({
			sheets: [["Sheet1", "rId1"]],
			relationships: [["rId1", `${REL}worksheet`, "worksheets/sheet1.xml"]],
			parts: { "xl/worksheets/sheet1.xml": WORKSHEET },
			overrides: [["xl/worksheets/sheet1.xml", MACROSHEET_TYPE]]
		})

		expect((await workbookFacts(bytes)).facts).toEqual({ ...NO_MACRO_FACTS, xlm: true })
	})

	it("reports an auto-run name, in any case, without making the workbook macro-enabled", async () => {
		for (const name of ["Auto_Open", "_xlnm.AUTO_CLOSE", "auto_activate1"]) {
			expect(await workbookFacts(workbook({ ...SHEET1, names: [name] })), name).toEqual({
				facts: { ...NO_MACRO_FACTS, xlm: true },
				macros: false,
				variant: "xlsx"
			})
		}

		expect((await workbookFacts(workbook({ ...SHEET1, names: ["AutoOpen", "Print_Area"] }))).facts).toEqual(NO_MACRO_FACTS)
	})
})

// --- .xls and .xlsb ---

// Lbl: flags (fBuiltin 0x20), chKey, cch, cce, 8 bytes, then the name after its high-byte flag.
function lbl(name: string | number): Uint8Array {
	const builtin = typeof name === "number"
	const chars = builtin ? String.fromCharCode(name) : name

	return xlsRecord(
		0x0018,
		concat(u16(builtin ? 0x0020 : 0), Uint8Array.of(0, chars.length), u16(0), new Uint8Array(8), Uint8Array.of(0), latin1(chars))
	)
}

describe("legacy workbook macro facts", () => {
	const plain = (): Uint8Array => xlsWorkbookStream([{ name: "Sheet1", records: [] }])

	it("reports none for a plain .xls", async () => {
		expect((await xlsToXlsx(await xlsFile(plain()))).macroFacts).toEqual(NO_MACRO_FACTS)
	})

	it("reports a _VBA_PROJECT_CUR storage", async () => {
		const file = await xlsFile(plain(), [{ path: ["_VBA_PROJECT_CUR", "VBA", "dir"], bytes: new Uint8Array(16) }])
		const converted = await xlsToXlsx(file)

		expect(converted.macroFacts).toEqual(VBA_MACRO_FACTS)
		expect(converted.lossy).toContainEqual(expect.objectContaining({ kind: "macros" }))
		expect(await legacyWorkbookMacroFacts(file)).toEqual(VBA_MACRO_FACTS)
	})

	it("reports a built-in or named auto-run name", async () => {
		for (const name of [0x01, 0x02, "Auto_Open_x"]) {
			const file = await xlsFile(xlsWorkbookStream([{ name: "Sheet1", records: [] }], undefined, [lbl(name)]))

			expect((await xlsToXlsx(file)).macroFacts, String(name)).toEqual({ ...NO_MACRO_FACTS, xlm: true })
		}
	})

	it("reads an Excel 5.0/95 workbook's macro sheets apart from its cells", async () => {
		const biff5 = (dt: number): Uint8Array =>
			concat(
				xlsRecord(0x0809, concat(u16(0x0500), u16(0x0005), new Uint8Array(12))),
				xlsRecord(0x0085, concat(u32(0), Uint8Array.of(0, dt, 6), latin1("Macro1"))),
				xlsRecord(0x000a)
			)
		const book = (dt: number): Promise<Uint8Array> => cfbBytes([{ path: ["Book"], bytes: biff5(dt) }])

		expect(await legacyWorkbookMacroFacts(await book(1))).toEqual({ ...NO_MACRO_FACTS, xlm: true })
		expect(await legacyWorkbookMacroFacts(await book(0))).toEqual(NO_MACRO_FACTS)
	})

	it("reports a binary workbook's VBA project and macro sheets", async () => {
		// A BIFF12 record: type and size as 7-bit variable-length integers (sizes here stay under 128).
		const biff12 = (type: number, data: Uint8Array = new Uint8Array(0)): Uint8Array =>
			concat(type > 0x7f ? Uint8Array.of((type & 0x7f) | 0x80, type >>> 7) : Uint8Array.of(type), Uint8Array.of(data.length), data)
		const wide = (text: string): Uint8Array => concat(u32(text.length), ...Array.from(text, c => u16(c.charCodeAt(0))))
		// BrtBundleSh: hsState, iTabID, strRelID, strName.
		const bundle = (name: string, id: string): Uint8Array => biff12(156, concat(u32(0), u32(1), wide(id), wide(name)))
		const xlsb = (relationships: readonly Rel[], sheets: readonly Uint8Array[]): Uint8Array =>
			zipSync({
				"[Content_Types].xml": strToU8(
					'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="bin" ContentType="application/vnd.ms-excel.worksheet"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.bin" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/><Override PartName="/xl/macrosheets/sheet2.bin" ContentType="application/vnd.ms-excel.macrosheet"/></Types>'
				),
				"_rels/.rels": rels([["rId1", `${REL}officeDocument`, "xl/workbook.bin"]]),
				"xl/workbook.bin": concat(biff12(131), ...sheets, biff12(132)),
				"xl/_rels/workbook.bin.rels": rels(relationships),
				"xl/worksheets/sheet1.bin": new Uint8Array(0),
				"xl/macrosheets/sheet2.bin": new Uint8Array(0)
			})
		const sheet: Rel = ["rId1", `${REL}worksheet`, "worksheets/sheet1.bin"]

		expect((await xlsbToXlsx(xlsb([sheet], [bundle("S", "rId1")]))).macroFacts).toEqual(NO_MACRO_FACTS)
		expect(
			(await xlsbToXlsx(xlsb([sheet, ["rId9", `${MS_REL}vbaProject`, "vbaProject.bin"]], [bundle("S", "rId1")]))).macroFacts
		).toEqual(VBA_MACRO_FACTS)
		// Related as a worksheet, typed as a macro sheet.
		expect(
			(
				await xlsbToXlsx(
					xlsb([sheet, ["rId2", `${REL}worksheet`, "macrosheets/sheet2.bin"]], [bundle("S", "rId1"), bundle("M", "rId2")])
				)
			).macroFacts
		).toEqual({ ...NO_MACRO_FACTS, xlm: true })
		// Related as a macro sheet, typed as a worksheet and listed in no bundle.
		expect(
			(await xlsbToXlsx(xlsb([sheet, ["rId3", `${MS_REL}xlMacrosheet`, "worksheets/sheet1.bin"]], [bundle("S", "rId1")]))).macroFacts
		).toEqual({ ...NO_MACRO_FACTS, xlm: true })
	})
})

// --- Word ---

describe("document macro facts", () => {
	it("reports a docx VBA project and a macro-enabled main part", async () => {
		const project = await openSynthetic({
			body: p("x"),
			relationships: [{ id: "rIdVba", type: "vbaProject", target: "vbaProject.bin" }],
			parts: [{ name: "word/vbaProject.bin", contentType: "application/vnd.ms-office.vbaProject", data: new Uint8Array([1, 2, 3]) }]
		})
		const enabled = await openSynthetic({ body: p("x"), mainContentType: "application/vnd.ms-word.document.macroEnabled.main+xml" })
		const plain = await openSynthetic({ body: p("x") })

		expect(project.facts.macroFacts).toEqual(VBA_MACRO_FACTS)
		expect(enabled.facts.macroFacts).toEqual(VBA_MACRO_FACTS)
		expect(plain.facts.macroFacts).toEqual(NO_MACRO_FACTS)
	})

	it("reports a .doc Macros storage, with or without a VBA storage", async () => {
		const doc = (streams: { path: string[]; bytes: Uint8Array }[]) => buildDoc({ pieces: [{ text: "x\r" }], streams })
		const withVba = await readDocFile(bytesSource(await doc([{ path: ["Macros", "VBA", "dir"], bytes: new Uint8Array(16) }])))
		const without = await readDocFile(bytesSource(await doc([{ path: ["Macros", "PROJECT"], bytes: Uint8Array.of(1) }])))
		const plain = await readDocFile(bytesSource(await doc([])))

		expect([withVba.macros, withVba.macroFacts]).toEqual([true, VBA_MACRO_FACTS])
		// No VBA storage to keep, yet the notice still shows.
		expect([without.macros, without.macroFacts]).toEqual([false, VBA_MACRO_FACTS])
		expect(plain.macroFacts).toEqual(NO_MACRO_FACTS)
	})
})

// --- PowerPoint ---

describe("deck macro facts", () => {
	// DocInfoListContainer > VBAInfoContainer > VBAInfoAtom: persistIdRef, fHasMacros, version 2.
	const vbaInfo = (persistIdRef: number, hasMacros: number): Uint8Array =>
		container(0x07d0, [container(0x03ff, [record(0x0400, concat(u32(persistIdRef), u32(hasMacros), u32(2)), 0, 2)])])
	const facts = async (documentRecords: readonly Uint8Array[]): Promise<MacroFacts> => {
		const built = await buildPpt({ slides: [{ shapes: [] }], documentRecords })
		const result = await pptToPptx(bytesSource(built.bytes))

		if (result.kind !== "converted") throw new Error(result.reason)

		return result.macroFacts
	}

	it("reports any VBAInfoAtom naming a project or setting fHasMacros", async () => {
		expect(await facts([vbaInfo(77, 1)])).toEqual(VBA_MACRO_FACTS)
		expect(await facts([vbaInfo(0, 1)])).toEqual(VBA_MACRO_FACTS)
		expect(await facts([vbaInfo(77, 0)])).toEqual(VBA_MACRO_FACTS)
		expect(await facts([vbaInfo(0, 0)])).toEqual(NO_MACRO_FACTS)
		expect(await facts([])).toEqual(NO_MACRO_FACTS)
	})
})

// --- OpenDocument ---

describe("OpenDocument macro facts", () => {
	const odf = async (extra: Record<string, Uint8Array>): Promise<MacroFacts> => {
		const opened = await OdfPackage.open(
			bytesSource(
				zipSync({
					mimetype: [strToU8("application/vnd.oasis.opendocument.text"), { level: 0 }],
					"content.xml": strToU8('<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>'),
					...extra
				})
			)
		)

		if (!opened.ok) throw new Error(opened.message)

		expect(opened.package.facts.macros).toBe(hasMacros(opened.package.facts.macroFacts))

		return opened.package.facts.macroFacts
	}
	const module = strToU8("<script:module/>")

	it("tells Basic libraries from scripts", async () => {
		expect(await odf({})).toEqual(NO_MACRO_FACTS)
		expect(await odf({ "Basic/Standard/Module1.xml": module })).toEqual({ ...NO_MACRO_FACTS, basic: true })
		expect(await odf({ "Scripts/python/x.py": strToU8("") })).toEqual({ ...NO_MACRO_FACTS, scripts: true })
		expect(await odf({ "Basic/script-lc.xml": module, "Scripts/beanshell/x.bsh": strToU8("") })).toEqual({
			...NO_MACRO_FACTS,
			basic: true,
			scripts: true
		})
	})
})

// --- Macro-free copies of OPC packages ---

describe("macroFreePlan", () => {
	const R = (entries: readonly Rel[], owner: string): Relationships => parseRelationships(rels(entries), owner)
	const types = (defaults: [string, string][], overrides: [string, string][] = []): ContentTypes =>
		new ContentTypes(new Map(defaults), new Map(overrides))

	it("recognizes a VBA project relationship under any namespace, external ones included", () => {
		const relationships = R(
			[
				["a", `${MS_REL}vbaProject`, "vbaProject.bin"],
				["b", "urn:other/vbaProject", "x.bin"],
				["c", `${MS_REL}vbaProjectSignature`, "s.bin"]
			],
			"word/document.xml"
		)

		expect(relationships.all.filter(isVbaProjectRelationship).map(item => item.id)).toEqual(["a", "b"])
	})

	it("leaves out what only the project reaches, keeps a part another part relates and a Default parts rely on", () => {
		const related = new Map([
			[
				"word/document.xml",
				R(
					[
						["v", `${MS_REL}vbaProject`, "vbaProject.bin"],
						["o", `${REL}oleObject`, "shared.bin"]
					],
					"word/document.xml"
				)
			],
			[
				"word/vbaproject.bin",
				R(
					[
						["d", `${MS_REL}wordVbaData`, "vbaData.xml"],
						["s", `${REL}oleObject`, "shared.bin"]
					],
					"word/vbaProject.bin"
				)
			]
		])
		const plan = macroFreePlan({
			main: "word/document.xml",
			related,
			partKeys: ["word/document.xml", "word/vbaproject.bin", "word/vbadata.xml", "word/shared.bin"],
			types: types([["bin", "application/vnd.ms-office.vbaProject"]], [["word/vbadata.xml", "application/vnd.ms-word.vbaData+xml"]])
		})

		if (!plan.ok) throw new Error(plan.part)

		expect(plan.projects.map(item => item.id)).toEqual(["v"])
		expect([...plan.removed].sort()).toEqual([
			"word/_rels/vbadata.xml.rels",
			"word/_rels/vbaproject.bin.rels",
			"word/vbadata.xml",
			"word/vbaproject.bin"
		])
		expect(plan.removeOverrideKeys).toEqual(["word/vbadata.xml"])
		// shared.bin stays and has no Override: the bin Default stays with it.
		expect(plan.removeDefaultKeys).toEqual([])
	})

	it("drops a VBA Default nothing left relies on, and refuses a project that reaches the main part", () => {
		const main = "word/document.xml"
		const ok = macroFreePlan({
			main,
			related: new Map([[main, R([["v", `${MS_REL}vbaProject`, "vbaProject.bin"]], main)]]),
			partKeys: [main, "word/vbaproject.bin"],
			types: types([
				["bin", "application/vnd.ms-office.vbaProject"],
				["xml", "application/xml"]
			]),
			overridden: new Set([main])
		})

		expect(ok.ok && ok.removeDefaultKeys).toEqual(["bin"])

		const looped = macroFreePlan({
			main,
			related: new Map([
				[main, R([["v", `${MS_REL}vbaProject`, "vbaProject.bin"]], main)],
				["word/vbaproject.bin", R([["x", `${REL}styles`, "document.xml"]], "word/vbaProject.bin")]
			]),
			partKeys: [main, "word/vbaproject.bin"],
			types: types([])
		})

		expect(looped).toEqual({ ok: false, part: main })
	})

	it("keeps what a kept part relates, so no relationship left points at a removed part", () => {
		const main = "word/document.xml"
		const plan = macroFreePlan({
			main,
			related: new Map([
				[
					main,
					R(
						[
							["v", `${MS_REL}vbaProject`, "vbaProject.bin"],
							["o", `${REL}oleObject`, "a.bin"]
						],
						main
					)
				],
				["word/vbaproject.bin", R([["a", `${REL}oleObject`, "a.bin"]], "word/vbaProject.bin")],
				["word/a.bin", R([["b", `${REL}oleObject`, "b.bin"]], "word/a.bin")],
				["word/b.bin", R([["c", `${REL}oleObject`, "c.bin"]], "word/b.bin")]
			]),
			partKeys: [main, "word/vbaproject.bin", "word/a.bin", "word/b.bin", "word/c.bin"],
			types: types([["bin", "application/vnd.ms-office.vbaProject"]])
		})

		if (!plan.ok) throw new Error(plan.part)

		expect([...plan.removed].sort()).toEqual(["word/_rels/vbaproject.bin.rels", "word/vbaproject.bin"])
	})
})

// --- Corpus ---

const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "corpus", "catalogue.json"), "utf8")) as {
	files: { path: string }[]
}
const listed = (key: string): string[] => catalogue.files.filter(file => JSON.stringify(file).includes(`"${key}":1`)).map(file => file.path)
const present = (paths: readonly string[]): string[] => paths.filter(path => existsSync(join(CORPUS_DIR, path)))

// The facts of a corpus file from the reader its extension opens with; undefined for a deck package, whose reader
// keeps the project as an opaque part instead.
async function corpusFacts(path: string, bytes: Uint8Array): Promise<MacroFacts | boolean> {
	const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
	const source = bytesSource(bytes)

	switch (extension) {
		case "xlsx":
		case "xlsm":
		case "xltm":
			return (await workbookFacts(bytes)).facts
		case "xls":
			try {
				return (await xlsToXlsx(bytes)).macroFacts
			} catch (error) {
				// As the host does: only a workbook older than BIFF8 falls back to the inspection.
				if (!(error instanceof XlsReadError && error.code === "version")) throw error

				return legacyWorkbookMacroFacts(bytes)
			}
		case "xlsb":
			return (await xlsbToXlsx(bytes)).macroFacts
		case "docm": {
			const opened = await openDocxPackage(source)

			if (!opened.ok) throw new Error(opened.message)

			return opened.package.facts.macroFacts
		}
		case "doc":
			return (await readDocFile(source)).macroFacts
		case "ppt": {
			const converted = await pptToPptx(source)

			if (converted.kind !== "converted") throw new Error(converted.reason)

			return converted.macroFacts
		}
		case "pptm":
		case "potm":
		case "ppsm": {
			const opened = await openPptx(source)

			if (opened.kind !== "opened") throw new Error(opened.reason)

			return opened.deck.opaque.some(ref => ref.kind === "vbaProject")
		}
		default: {
			const opened = await OdfPackage.open(source)

			if (!opened.ok) throw new Error(opened.message)

			return opened.package.facts.macroFacts
		}
	}
}

describe.skipIf(present(listed("macros")).length === 0)("corpus macro facts", () => {
	it("every corpus file with macros reports them", { timeout: 600_000 }, async () => {
		const missed: string[] = []

		for (const path of present(listed("macros"))) {
			const facts = await corpusFacts(path, new Uint8Array(readFileSync(join(CORPUS_DIR, path))))

			if (facts === false || (facts !== true && !hasMacros(facts))) missed.push(path)
		}

		expect(missed).toEqual([])
	})

	it.skipIf(present(listed("macroSheets")).length === 0)("the corpus workbook with macro sheets reports Excel 4.0 macros", async () => {
		for (const path of present(listed("macroSheets"))) {
			const facts = await corpusFacts(path, new Uint8Array(readFileSync(join(CORPUS_DIR, path))))

			expect(facts !== true && facts !== false && facts.xlm, path).toBe(true)
		}
	})
})
