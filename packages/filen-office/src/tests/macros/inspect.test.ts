import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { strToU8, unzipSync, zipSync } from "fflate"
import { beforeAll, describe, expect, it } from "vitest"
import { cfbBytes } from "../../core/cfb"
import { MACRO_PROJECT_LIMITS } from "../../core/macros/limits"
import { readOvbaProject } from "../../core/macros/ovba/modules"
import {
	contentNormalizedData,
	formsNormalizedData,
	projectNormalizedData,
	readNormalizationInput,
	v3ContentNormalizedData
} from "../../core/macros/ovba/normalize"
import type { MacroProject, MacroProjectReadable } from "../../core/macros/types"
import { bytesSource } from "../../core/opc"
import { inspectMacros, type MacroInspection } from "../../dom/macros/inspect"
import { concat, latin1, memorySource, projectStreams, u16, vbaProjectBin, type FixtureProject } from "./fixtures/project"
import { certificate, macroCryptoDeps, rsaKey, signatureBlob, type FixtureKey } from "./fixtures/signature"

// The inspection entry: one call over a document's bytes returns the project, its
// signature state and the stomping flag, never touching the interpreter.

const NOW = Date.UTC(2026, 11, 17)
const OPTIONS = { now: NOW, deps: macroCryptoDeps }

const PROJECT: FixtureProject = {
	modules: [
		{ name: "ThisWorkbook", kind: "document", source: 'Attribute VB_Name = "ThisWorkbook"\r\nOption Explicit\r\n' },
		{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    MsgBox "Hi"\r\nEnd Sub\r\n' }
	]
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex")
}

// --- Fixture documents ---

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
const MS_REL = "http://schemas.microsoft.com/office/"

function rels(entries: readonly (readonly [type: string, target: string])[]): Uint8Array {
	return strToU8(
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
			.map(([type, target], k) => `<Relationship Id="rId${String(k + 1)}" Type="${type}" Target="${target}"/>`)
			.join("")}</Relationships>`
	)
}

type SignatureKind = "vbaProjectSignature" | "vbaProjectSignatureAgile" | "vbaProjectSignatureV3"

const SIGNATURE_NAMESPACES: Readonly<Record<SignatureKind, string>> = {
	vbaProjectSignature: "2006",
	vbaProjectSignatureAgile: "2014",
	vbaProjectSignatureV3: "2020/07"
}

interface XlsmOptions {
	readonly signatures?: readonly (readonly [kind: SignatureKind, bytes: Uint8Array])[]
	readonly autoOpen?: boolean
}

// A macro-enabled workbook carrying `bin` (a vbaProject.bin), or none.
function xlsm(bin: Uint8Array | undefined, options: XlsmOptions = {}): Uint8Array {
	const signatures = options.signatures ?? []
	const parts: Record<string, Uint8Array> = {
		"[Content_Types].xml": strToU8(
			'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/>' +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
				'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/></Types>'
		),
		"_rels/.rels": rels([[`${REL}officeDocument`, "xl/workbook.xml"]]),
		"xl/workbook.xml": strToU8(
			'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets/>' +
				(options.autoOpen === true ? '<definedNames><definedName name="Auto_Open">Sheet1!$A$1</definedName></definedNames>' : "") +
				"</workbook>"
		),
		"xl/_rels/workbook.xml.rels": rels(bin === undefined ? [] : [[`${MS_REL}2006/relationships/vbaProject`, "vbaProject.bin"]])
	}

	if (bin !== undefined) {
		parts["xl/vbaProject.bin"] = bin
	}

	if (signatures.length > 0) {
		parts["xl/_rels/vbaProject.bin.rels"] = rels(
			signatures.map(([kind]) => [`${MS_REL}${SIGNATURE_NAMESPACES[kind]}/relationships/${kind}`, `${kind}.bin`])
		)

		for (const [kind, bytes] of signatures) {
			parts[`xl/${kind}.bin`] = bytes
		}
	}

	return zipSync(parts)
}

const ODF_NS =
	'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0" ' +
	'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" ' +
	'xmlns:dom="http://www.w3.org/2001/xml-events" xmlns:ooo="http://openoffice.org/2004/office"'

function listener(event: string): string {
	return `<script:event-listener script:language="ooo:script" script:event-name="${event}" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document" xlink:type="simple"/>`
}

function odfContent(body: string): Uint8Array {
	return strToU8(
		`<?xml version="1.0" encoding="UTF-8"?><office:document-content ${ODF_NS}><office:body>${body}</office:body></office:document-content>`
	)
}

// A flat presentation (.fodp) with `scripts` in office:scripts and a shape bound by `listeners`.
function flatOdf(scripts: string, listeners: string): Uint8Array {
	return strToU8(
		`<?xml version="1.0" encoding="UTF-8"?>\n<office:document ${ODF_NS} office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.presentation">` +
			`<office:scripts>${scripts}</office:scripts>` +
			`<office:body><office:presentation><draw:page draw:name="One"><draw:custom-shape draw:name="Shape"><office:event-listeners>${listeners}</office:event-listeners></draw:custom-shape></draw:page></office:presentation></office:body>` +
			"</office:document>"
	)
}

// LibreOffice's flat form of a document library with one module, and a linked library.
const FLAT_BASIC =
	'<office:script script:language="ooo:Basic"><ooo:libraries>' +
	'<ooo:library-embedded ooo:name="Standard"><ooo:module ooo:name="Module1"><ooo:source-code>Sub Main\n  MsgBox &quot;a &lt; b &amp; c&quot;\nEnd Sub\n</ooo:source-code></ooo:module></ooo:library-embedded>' +
	'<ooo:library-linked ooo:name="Tools" xlink:href="file:///tools/script.xlb" xlink:type="simple"/>' +
	"</ooo:libraries></office:script>"

// A text document with a Basic library, a Python script and `content` as content.xml.
function odt(content: Uint8Array, extra: Record<string, Uint8Array> = {}): Uint8Array {
	return zipSync({
		mimetype: strToU8("application/vnd.oasis.opendocument.text"),
		"content.xml": content,
		"Basic/script-lc.xml": strToU8(
			'<?xml version="1.0" encoding="UTF-8"?><library:libraries xmlns:library="http://openoffice.org/2000/library" xmlns:xlink="http://www.w3.org/1999/xlink">' +
				'<library:library library:name="Standard" library:link="false"/></library:libraries>'
		),
		"Basic/Standard/script-lb.xml": strToU8(
			'<?xml version="1.0" encoding="UTF-8"?><library:library xmlns:library="http://openoffice.org/2000/library" library:name="Standard" library:readonly="false" library:passwordprotected="false">' +
				'<library:element library:name="Module1"/></library:library>'
		),
		"Basic/Standard/Module1.xml": strToU8(
			'<?xml version="1.0" encoding="UTF-8"?><script:module xmlns:script="http://openoffice.org/2000/script" script:name="Module1" script:language="StarBasic" script:moduleType="normal">Sub Main\nEnd Sub\n</script:module>'
		),
		"Scripts/python/evil.py": strToU8("import os\n"),
		...extra
	})
}

function readable(project: MacroProject): MacroProjectReadable {
	if (!project.readable) {
		throw new Error(`expected a readable project, got: ${project.reason}`)
	}

	return project
}

function projectOf(inspection: MacroInspection): Extract<MacroInspection, { kind: "project" }> {
	if (inspection.kind !== "project") {
		throw new Error(`expected a project, got ${JSON.stringify(inspection)}`)
	}

	return inspection
}

// --- Tests ---

describe("inspectMacros", () => {
	let key: FixtureKey

	beforeAll(async () => {
		key = await rsaKey()
	})

	it("returns the project, its digest, an unsigned state and no stomping for a clean workbook", async () => {
		const bin = await vbaProjectBin(projectStreams(PROJECT))
		const inspection = projectOf(await inspectMacros(xlsm(bin), OPTIONS))
		const project = readable(inspection.project)

		expect(project.container).toBe("ooxml")
		expect(project.language).toBe("vba")
		expect(project.modules.map(module => [module.name, module.kind, module.stomped])).toEqual([
			["ThisWorkbook", "document", false],
			["Module1", "standard", false]
		])
		expect(project.modules[1]?.source).toContain('MsgBox "Hi"')
		expect(inspection.projectDigest).toBe(sha256(bin))
		expect(inspection.signature).toEqual({ state: "unsigned", signatures: [] })
		expect(inspection.stomped).toBe(false)
		expect(inspection.xlm).toEqual({ kind: "none" })
	})

	it("accepts a byte source as well as bytes", async () => {
		const bytes = xlsm(await vbaProjectBin(projectStreams(PROJECT)))
		expect(await inspectMacros(bytesSource(bytes), OPTIONS)).toEqual(await inspectMacros(bytes, OPTIONS))
	})

	it("verifies the signatures: V3 weak while its reading is unconfirmed, a tampered project unverifiable", async () => {
		const streams = projectStreams(PROJECT)
		const read = await readOvbaProject(memorySource(streams))

		if (!read.ok) {
			throw new Error(read.reason)
		}

		const input = await readNormalizationInput(memorySource(streams), read.project)
		const v3 = await signatureBlob({
			format: "v3",
			signed: [v3ContentNormalizedData(input).data, projectNormalizedData(input).data],
			key,
			certificate: certificate({ spki: key.spki, commonName: "Microsoft Corporation" })
		})
		const signed = projectOf(
			await inspectMacros(xlsm(await vbaProjectBin(streams), { signatures: [["vbaProjectSignatureV3", v3]] }), OPTIONS)
		)

		expect(signed.signature.state).toBe("weak")
		// The name is in the details only, unverified; never in anything the banner reads.
		expect(signed.signature.signatures[0]?.subjectName).toBe("Microsoft Corporation")
		expect(signed.stomped).toBe(false)

		const tampered = new Map(streams)
		const other = projectStreams({
			modules: [
				PROJECT.modules[0]!,
				{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    Kill "x"\r\nEnd Sub\r\n' }
			]
		})

		tampered.set("VBA/Module1", other.get("VBA/Module1")!)

		const broken = projectOf(
			await inspectMacros(xlsm(await vbaProjectBin(tampered), { signatures: [["vbaProjectSignatureV3", v3]] }), OPTIONS)
		)

		// No Office-signed V3 sample confirms the normalized data: a mismatch cannot be told from a misreading.
		expect(broken.signature.state).toBe("unverifiable")
	})

	it("calls an agile signature weak", async () => {
		const streams = projectStreams(PROJECT)
		const read = await readOvbaProject(memorySource(streams))

		if (!read.ok) {
			throw new Error(read.reason)
		}

		const input = await readNormalizationInput(memorySource(streams), read.project)
		const agile = await signatureBlob({
			format: "agile",
			signed: [contentNormalizedData(input).data, formsNormalizedData(input).data],
			key,
			certificate: certificate({ spki: key.spki })
		})
		const bytes = xlsm(await vbaProjectBin(streams), { signatures: [["vbaProjectSignatureAgile", agile]] })

		expect(projectOf(await inspectMacros(bytes, OPTIONS)).signature.state).toBe("weak")
	})

	it("flags stomping together with the signature state", async () => {
		const streams = projectStreams({
			modules: [
				// Source blanked, p-code kept: a cache that holds no source-shaped line table.
				{
					name: "Module1",
					kind: "standard",
					source: 'Attribute VB_Name = "Module1"\r\n',
					performanceCache: new Uint8Array(0x300).fill(0xa5)
				},
				{ name: "Module2", kind: "standard", source: "Sub X()\r\nEnd Sub\r\n" }
			]
		})

		// A _VBA_PROJECT version Office runs the cache of (VBA 7).
		streams.set("VBA/_VBA_PROJECT", concat(u16(0x61cc), u16(0xb2), Uint8Array.of(0, 0, 0)))

		const inspection = projectOf(await inspectMacros(xlsm(await vbaProjectBin(streams)), OPTIONS))

		expect(inspection.stomped).toBe(true)
		expect(readable(inspection.project).modules.map(module => [module.name, module.stomped])).toEqual([
			["Module1", true],
			["Module2", false]
		])
		expect(inspection.signature.state).toBe("unsigned")
	})

	it("lists XLM auto-run names with the VBA project, and alone", async () => {
		const withVba = projectOf(await inspectMacros(xlsm(await vbaProjectBin(projectStreams(PROJECT)), { autoOpen: true }), OPTIONS))

		expect(withVba.xlm).toEqual({ kind: "found", xlm: { sheets: [], autoNames: ["Auto_Open"] } })
		expect(withVba.project.xlm?.autoNames).toEqual(["Auto_Open"])

		const alone = await inspectMacros(xlsm(undefined, { autoOpen: true }), OPTIONS)

		expect(alone).toEqual({ kind: "none", xlm: { kind: "found", xlm: { sheets: [], autoNames: ["Auto_Open"] } } })
	})

	it("reads a .doc project from its Macros storage", async () => {
		const streams = projectStreams(PROJECT)
		const bytes = await cfbBytes([
			{ path: ["WordDocument"], bytes: new Uint8Array(512) },
			...[...streams].map(([path, data]) => ({ path: ["Macros", ...path.split("/")], bytes: data }))
		])
		const inspection = projectOf(await inspectMacros(bytes, OPTIONS))

		expect(inspection.project.container).toBe("doc")
		expect(readable(inspection.project).modules).toHaveLength(2)
	})

	it("reads a Basic project with its event bindings, refusing every trigger but a click", async () => {
		const content = odfContent(
			`<draw:custom-shape draw:name="Shape"><office:event-listeners>${listener("dom:click")}${listener("dom:mouseover")}</office:event-listeners></draw:custom-shape>`
		)
		const inspection = projectOf(await inspectMacros(odt(content), OPTIONS))
		const project = readable(inspection.project)

		expect(project.language).toBe("basic")
		expect(project.modules.map(module => [module.library, module.name])).toEqual([["Standard", "Module1"]])
		expect(project.scripts).toEqual(["Scripts/python/evil.py"])
		expect(project.events.map(event => [event.event, event.trigger])).toEqual([
			["dom:click", true],
			["dom:mouseover", false]
		])
		expect(inspection.signature.state).toBe("unsigned")
		expect(inspection.stomped).toBe(false)
	})

	it("reads the Basic libraries a flat document embeds in office:scripts, with its event bindings", async () => {
		const inspection = projectOf(await inspectMacros(flatOdf(FLAT_BASIC, listener("dom:click")), OPTIONS))
		const project = readable(inspection.project)

		expect(project.container).toBe("odf")
		expect(project.modules.map(module => [module.library, module.name, module.source])).toEqual([
			["Standard", "Module1", 'Sub Main\n  MsgBox "a < b & c"\nEnd Sub\n']
		])
		expect(project.refusedLibraries).toEqual([{ name: "Tools", reason: "linked" }])
		expect(project.events.map(event => [event.event, event.trigger])).toEqual([["dom:click", true]])
		expect(inspection.signature.state).toBe("unsigned")
	})

	it("never reports a flat document's Basic as no macros: a malformed library is unreadable, plain XML has none", async () => {
		const broken = projectOf(
			await inspectMacros(
				flatOdf(
					'<office:script script:language="ooo:Basic"><ooo:libraries><ooo:library-embedded ooo:name="../x"/></ooo:libraries></office:script>',
					""
				),
				OPTIONS
			)
		)

		expect(broken.project.readable).toBe(false)

		const cut = flatOdf(FLAT_BASIC, "")

		expect((await inspectMacros(cut.subarray(0, cut.length - 40), OPTIONS)).kind).toBe("unreadable")
		expect(await inspectMacros(flatOdf("", ""), OPTIONS)).toEqual({ kind: "none", xlm: { kind: "none" } })
		expect(await inspectMacros(strToU8("<svg xmlns='http://www.w3.org/2000/svg'/>"), OPTIONS)).toEqual({
			kind: "none",
			xlm: { kind: "none" }
		})
	})

	it("reports a flat document whose libraries are all empty as no macros, unless one is linked or holds anything", async () => {
		const inspect = (libraries: string): Promise<MacroInspection> =>
			inspectMacros(
				flatOdf(`<office:script script:language="ooo:Basic"><ooo:libraries>${libraries}</ooo:libraries></office:script>`, ""),
				OPTIONS
			)
		const empty = '<ooo:library-embedded ooo:name="Standard"/>'
		const none = { kind: "none", xlm: { kind: "none" } }

		expect(await inspect(empty)).toEqual(none)
		expect(await inspect(`${empty}<ooo:library-embedded ooo:name="Tools">\n</ooo:library-embedded>`)).toEqual(none)
		expect((await inspect(`${empty}<ooo:library-linked ooo:name="Tools"/>`)).kind).toBe("project")
		expect((await inspect(`${empty}<ooo:library-embedded ooo:name="Tools"><ooo:other/></ooo:library-embedded>`)).kind).toBe("project")

		const beside = projectOf(
			await inspect(
				`${empty}<ooo:library-embedded ooo:name="Tools"><ooo:module ooo:name="Module1"><ooo:source-code>Sub Main\nEnd Sub\n</ooo:source-code></ooo:module></ooo:library-embedded>`
			)
		)

		expect(readable(beside.project).modules.map(module => [module.library, module.name])).toEqual([["Tools", "Module1"]])
	})

	it("shows an ODF macro signature as present, not verified", async () => {
		const bytes = odt(odfContent(""), { "META-INF/macrosignatures.xml": strToU8("<document-signatures/>") })

		expect(projectOf(await inspectMacros(bytes, OPTIONS)).signature.state).toBe("notVerified")
	})

	it("refuses an ODF event part over its cap as unreadable, never as no macros", async () => {
		const huge = new Uint8Array(MACRO_PROJECT_LIMITS.odfEventPartBytes + 1).fill(0x20)
		const inspection = await inspectMacros(odt(huge), OPTIONS)

		expect(inspection.kind).toBe("unreadable")

		if (inspection.kind === "unreadable") {
			expect(inspection.container).toBe("odf")
		}
	})

	it("finds a Basic project in an ODF package that also carries [Content_Types].xml", async () => {
		const bytes = odt(odfContent(""), { "[Content_Types].xml": strToU8("<Types/>") })
		const project = readable(projectOf(await inspectMacros(bytes, OPTIONS)).project)

		expect(project.container).toBe("odf")
		expect(project.modules.map(module => module.name)).toEqual(["Module1"])
	})

	it("calls a zip with both an OOXML and an ODF macro project unreadable, never one of them alone", async () => {
		const bin = await vbaProjectBin(projectStreams(PROJECT))
		const both = unzipSync(xlsm(bin))
		const basic = unzipSync(odt(odfContent("")))
		const inspection = await inspectMacros(zipSync({ ...both, ...basic }), OPTIONS)

		expect(inspection.kind).toBe("unreadable")

		if (inspection.kind === "unreadable") {
			expect(inspection.container).toBeUndefined()
		}
	})

	it("fails closed: a corrupt dir stream, a broken container and an unknown file", async () => {
		const streams = projectStreams(PROJECT)

		streams.set("VBA/dir", Uint8Array.of(0x02, 0x00, 0x00))

		const corrupt = projectOf(await inspectMacros(xlsm(await vbaProjectBin(streams)), OPTIONS))

		expect(corrupt.project.readable).toBe(false)
		expect(corrupt.stomped).toBe(false)

		// A vbaProject relationship to a part that is not a compound file.
		const notCfb = await inspectMacros(xlsm(latin1("not a compound file")), OPTIONS)

		expect(notCfb.kind).toBe("unreadable")

		// A zip whose central directory is cut off.
		const zip = xlsm(await vbaProjectBin(projectStreams(PROJECT)))
		const cut = await inspectMacros(zip.subarray(0, zip.length - 10), OPTIONS)

		expect(cut).toMatchObject({ kind: "unreadable", container: undefined })

		expect(await inspectMacros(latin1("plain text, no container"), OPTIONS)).toEqual({ kind: "none", xlm: { kind: "none" } })
		expect(await inspectMacros(new Uint8Array(0), OPTIONS)).toEqual({ kind: "none", xlm: { kind: "none" } })
	})

	it("returns plain data that crosses a worker boundary unchanged", async () => {
		const inspection = await inspectMacros(xlsm(await vbaProjectBin(projectStreams(PROJECT)), { autoOpen: true }), OPTIONS)

		expect(structuredClone(inspection)).toEqual(inspection)
	})

	it("uses the platform's WebCrypto when no deps are given", async () => {
		const inspection = projectOf(
			await inspectMacros(xlsm(await vbaProjectBin(projectStreams(PROJECT))), { now: NOW, der: macroCryptoDeps.der })
		)

		expect(inspection.signature.state).toBe("unsigned")
	})
})

// --- Import graph ---

const SRC = resolve(import.meta.dirname, "..", "..")

// Every module of src/ that `file` reaches through relative static or dynamic imports and re-exports.
function reachable(file: string): Set<string> {
	const seen = new Set<string>()
	const stack = [file]
	const specifier = /(?:import|export)\s[^"']*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g

	while (stack.length > 0) {
		const current = stack.pop()!

		if (seen.has(current)) {
			continue
		}

		seen.add(current)

		for (const match of readFileSync(current, "utf8").matchAll(specifier)) {
			const target = match[1] ?? match[2] ?? match[3]

			if (target === undefined || !target.startsWith(".")) {
				continue
			}

			const base = resolve(dirname(current), target)
			const candidates = [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")]
			const found = candidates.find(candidate => {
				try {
					readFileSync(candidate)

					return true
				} catch {
					return false
				}
			})

			if (found !== undefined) {
				stack.push(found)
			}
		}
	}

	return seen
}

describe("the inspection entry's imports", () => {
	it("never reach the interpreter", () => {
		const modules = [...reachable(join(SRC, "dom", "macros", "inspect.ts"))].map(path =>
			path.slice(SRC.length + 1).replaceAll("\\", "/")
		)

		expect(modules).toContain("core/macros/ovba/signature.ts")
		expect(
			modules.filter(
				path => path.startsWith("core/macros/lang/") || path.includes("/macros/bridge/") || path.includes("/macros/model/")
			)
		).toEqual([])
	})
})
