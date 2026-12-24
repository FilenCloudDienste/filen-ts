import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { constants, deflateSync } from "node:zlib"
import { Zlib, zipSync, zlibSync } from "fflate"
import { describe, expect, it } from "vitest"
import { CfbFile, cfbBytes, type CfbWriteEntry } from "../../core/cfb"
import { MACRO_PROJECT_LIMITS, MACRO_SIGNATURE_LIMITS } from "../../core/macros/limits"
import { inflateBounded, locateCfb, locateMacroProject, locateOoxml, type MacroLocation } from "../../core/macros/locate"
import { readOvbaProject } from "../../core/macros/ovba/modules"
import type { MacroSource } from "../../core/macros/types"
import { OpcPackage, bytesSource } from "../../core/opc"
import type { LinkedPart } from "../../core/opc/package"
import { CORPUS_DIR } from "../corpusDir"
import { concat, latin1, projectStreams, u16, u32, utf16le, vbaProjectBin, type FixtureProject } from "./fixtures/project"

const SIMPLE: FixtureProject = {
	modules: [
		{ name: "ThisWorkbook", kind: "document", source: 'Attribute VB_Name = "ThisWorkbook"\r\nOption Explicit\r\n' },
		{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    MsgBox "Hi"\r\nEnd Sub\r\n' }
	]
}
const STREAMS = projectStreams(SIMPLE)
const MB = 1024 * 1024

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex")
}

function located(location: MacroLocation): MacroSource {
	if (location.kind !== "located") {
		throw new Error(`expected a located project, got ${JSON.stringify(location)}`)
	}

	return location.source
}

async function expectReadable(source: MacroSource): Promise<void> {
	const result = await readOvbaProject(source)

	expect(result.ok).toBe(true)

	if (result.ok) {
		expect(result.project.modules.map(module => module.dir.name)).toEqual(["ThisWorkbook", "Module1"])
	}
}

// A part never to be read: its read rejects, so a test fails if locate reads it.
function unreadPart(size: number): LinkedPart {
	return { size, read: () => Promise.reject(new Error("read a part that is over its cap")) }
}

// --- OOXML ---

const CONTENT_TYPES = latin1(
	'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
		'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
		'<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>' +
		'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/></Types>'
)

function rels(...relationships: readonly (readonly [string, string])[]): Uint8Array {
	return latin1(
		'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
			relationships
				.map(([type, target], k) => `<Relationship Id="rId${String(k + 1)}" Type="${type}" Target="${target}"/>`)
				.join("") +
			"</Relationships>"
	)
}

const OFFICE_DOCUMENT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
const VBA_PROJECT = "http://schemas.microsoft.com/office/2006/relationships/vbaProject"
const SIGNATURE = "http://schemas.microsoft.com/office/2006/relationships/vbaProjectSignature"
const SIGNATURE_AGILE = "http://schemas.microsoft.com/office/2014/relationships/vbaProjectSignatureAgile"
const SIGNATURE_V3 = "http://schemas.microsoft.com/office/2020/07/relationships/vbaProjectSignatureV3"

function ooxmlParts(
	project: Uint8Array | LinkedPart | undefined,
	extra: Record<string, Uint8Array | LinkedPart> = {}
): Map<string, Uint8Array | LinkedPart> {
	const parts = new Map<string, Uint8Array | LinkedPart>([
		["[Content_Types].xml", CONTENT_TYPES],
		["_rels/.rels", rels([OFFICE_DOCUMENT, "xl/workbook.xml"])],
		["xl/workbook.xml", latin1("<workbook/>")],
		["xl/_rels/workbook.xml.rels", rels([VBA_PROJECT, "vbaProject.bin"])]
	])

	if (project !== undefined) {
		parts.set("xl/vbaProject.bin", project)
	}

	for (const [name, part] of Object.entries(extra)) {
		parts.set(name, part)
	}

	return parts
}

describe("locateOoxml", () => {
	it("locates the main part's vbaProject part and its signature parts", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const legacy = Uint8Array.of(1, 2, 3)
		const v3 = Uint8Array.of(4, 5, 6)
		const pkg = OpcPackage.fromParts(
			ooxmlParts(bin, {
				"xl/_rels/vbaProject.bin.rels": rels(
					[SIGNATURE, "vbaProjectSignature.bin"],
					[SIGNATURE_V3, "vbaProjectSignatureV3.bin"],
					[SIGNATURE, "second.bin"]
				),
				"xl/vbaProjectSignature.bin": legacy,
				"xl/vbaProjectSignatureV3.bin": v3,
				"xl/second.bin": Uint8Array.of(9)
			})
		)
		const source = located(await locateOoxml(pkg))

		expect(source.container).toBe("ooxml")
		expect(source.projectDigest).toBe(sha256(bin))
		expect([...source.paths].sort()).toEqual([...STREAMS.keys()].sort())
		// One blob per kind, the first related.
		expect(source.signatures).toEqual([
			{ format: "legacy", bytes: legacy },
			{ format: "v3", bytes: v3 }
		])
		expect(await source.read("VBA/dir")).toEqual(STREAMS.get("VBA/dir"))
		expect(await source.read("vba/DIR")).toEqual(STREAMS.get("VBA/dir"))
		expect(await source.read("VBA/Missing")).toBeUndefined()
		expect(await source.read("VBA")).toBeUndefined()
		await expectReadable(source)
	})

	it("finds the agile signature and the strict officeDocument relationship", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const parts = ooxmlParts(bin, {
			"_rels/.rels": rels(["http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument", "xl/workbook.xml"]),
			"xl/_rels/vbaProject.bin.rels": rels([SIGNATURE_AGILE, "agile.bin"]),
			"xl/agile.bin": Uint8Array.of(7)
		})
		const source = located(await locateOoxml(OpcPackage.fromParts(parts)))

		expect(source.signatures).toEqual([{ format: "agile", bytes: Uint8Array.of(7) }])
	})

	it("finds no project without a vbaProject relationship, or without a main part", async () => {
		const bin = await vbaProjectBin(STREAMS)

		expect(await locateOoxml(OpcPackage.fromParts(ooxmlParts(bin, { "xl/_rels/workbook.xml.rels": rels() })))).toEqual({ kind: "none" })
		expect(await locateOoxml(OpcPackage.fromParts(ooxmlParts(bin, { "_rels/.rels": rels() })))).toEqual({ kind: "none" })
	})

	it("reports a relationship to a missing part as unreadable, never none", async () => {
		const location = await locateOoxml(OpcPackage.fromParts(ooxmlParts(undefined)))

		expect(location.kind).toBe("unreadable")
	})

	it("refuses a project part over the cap without reading it", async () => {
		const location = await locateOoxml(OpcPackage.fromParts(ooxmlParts(unreadPart(MACRO_PROJECT_LIMITS.projectBytes + 1))))

		expect(location).toMatchObject({ kind: "unreadable", container: "ooxml" })
	})

	it("keeps a signature part over the cap as an empty blob without reading it", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const parts = ooxmlParts(bin, {
			"xl/_rels/vbaProject.bin.rels": rels([SIGNATURE_V3, "big.bin"]),
			"xl/big.bin": unreadPart(MACRO_SIGNATURE_LIMITS.blobBytes + 1)
		})
		const source = located(await locateOoxml(OpcPackage.fromParts(parts)))

		expect(source.signatures).toEqual([{ format: "v3", bytes: new Uint8Array(0) }])
	})

	it("reports a project part that is not a compound file as unreadable", async () => {
		expect((await locateOoxml(OpcPackage.fromParts(ooxmlParts(latin1("not a compound file at all, really"))))).kind).toBe("unreadable")
	})

	it("ignores signature streams inside the vbaProject part, as Office does", async () => {
		const streams = new Map(STREAMS)

		streams.set("\u0005DigitalSignature", Uint8Array.of(8))
		streams.set("\u0005DigitalSignatureExt", Uint8Array.of(9))

		const bin = await vbaProjectBin(streams)
		const withRelated = ooxmlParts(bin, {
			"xl/_rels/vbaProject.bin.rels": rels([SIGNATURE, "vbaProjectSignature.bin"]),
			"xl/vbaProjectSignature.bin": Uint8Array.of(1)
		})
		const related = located(await locateOoxml(OpcPackage.fromParts(withRelated)))
		const alone = located(await locateOoxml(OpcPackage.fromParts(ooxmlParts(bin))))

		expect(related.signatures).toEqual([{ format: "legacy", bytes: Uint8Array.of(1) }])
		expect(alone.signatures).toEqual([])
		expect([...alone.paths].sort()).toEqual([...STREAMS.keys()].sort())
	})

	it("reports damaged relationships as unreadable", async () => {
		const parts = ooxmlParts(await vbaProjectBin(STREAMS), { "xl/_rels/workbook.xml.rels": latin1("<Relationships") })

		expect((await locateOoxml(OpcPackage.fromParts(parts))).kind).toBe("unreadable")
	})
})

// --- .doc and .xls ---

function storageEntries(root: string, streams: ReadonlyMap<string, Uint8Array>): CfbWriteEntry[] {
	return [...streams].map(([path, bytes]) => ({ path: [root, ...path.split("/")], bytes }))
}

async function binaryFile(main: string, root: string | undefined, extra: readonly CfbWriteEntry[] = []): Promise<Uint8Array> {
	return cfbBytes([
		{ path: [main], bytes: latin1("main stream") },
		...(root === undefined ? [] : storageEntries(root, STREAMS)),
		...extra
	])
}

async function locateBytes(bytes: Uint8Array): Promise<MacroLocation> {
	return locateCfb(await CfbFile.open(bytesSource(bytes)))
}

describe("locateCfb: .doc and .xls", () => {
	it("locates a Word document's Macros storage with its signature streams", async () => {
		const signature = Uint8Array.of(1, 2, 3, 4)
		const bytes = await binaryFile("WordDocument", "Macros", [{ path: ["Macros", "\u0005DigitalSignature"], bytes: signature }])
		const source = located(await locateBytes(bytes))

		expect(source.container).toBe("doc")
		expect([...source.paths].sort()).toEqual([...STREAMS.keys()].sort())
		expect(source.signatures).toEqual([{ format: "legacy", bytes: signature }])
		expect(source.projectDigest).toMatch(/^[0-9a-f]{64}$/)
		await expectReadable(source)
	})

	it("locates a workbook's _VBA_PROJECT_CUR storage and names agile and V3 signature streams", async () => {
		const bytes = await binaryFile("Workbook", "_VBA_PROJECT_CUR", [
			{ path: ["_VBA_PROJECT_CUR", "\u0005DigitalSignatureEx"], bytes: Uint8Array.of(1) },
			{ path: ["_VBA_PROJECT_CUR", "\u0005DigitalSignatureExt"], bytes: Uint8Array.of(2) }
		])
		const source = located(await locateBytes(bytes))

		expect(source.container).toBe("xls")
		expect(source.signatures).toEqual([
			{ format: "agile", bytes: Uint8Array.of(1) },
			{ format: "v3", bytes: Uint8Array.of(2) }
		])
		await expectReadable(source)
	})

	it("keeps the first signature stream of each kind", async () => {
		const bytes = await binaryFile("Workbook", "_VBA_PROJECT_CUR", [
			{ path: ["_VBA_PROJECT_CUR", "\u0005DigitalSignatureEx"], bytes: Uint8Array.of(1) },
			{ path: ["_VBA_PROJECT_CUR", "\u0005DigitalSignatureAgile"], bytes: Uint8Array.of(2) }
		])
		const source = located(await locateBytes(bytes))

		expect(source.signatures).toHaveLength(1)
		expect(source.signatures[0]?.format).toBe("agile")
	})

	it("refuses two entries whose names differ only by case", async () => {
		// The writer refuses such names, so a stream "DIS" is renamed "DIR" in the written directory, next to "dir".
		const bytes = await binaryFile("Workbook", "_VBA_PROJECT_CUR", [
			{ path: ["_VBA_PROJECT_CUR", "VBA", "DIS"], bytes: Uint8Array.of(1) }
		])
		const name = concat(utf16le("DIS"), u16(0))
		let at = -1

		for (let k = 0; k + name.length <= bytes.length && at === -1; k++) {
			if (name.every((byte, j) => bytes[k + j] === byte)) {
				at = k
			}
		}

		expect(at).toBeGreaterThanOrEqual(0)
		bytes.set(utf16le("R"), at + 4)

		expect(await locateBytes(bytes)).toMatchObject({
			kind: "unreadable",
			container: "xls",
			reason: "The macro project has two entries of the same name"
		})
	})

	it("binds the digest to every name and byte of the storage, signatures excluded", async () => {
		const digest = async (extra: readonly CfbWriteEntry[] = [], streams = STREAMS): Promise<string> =>
			located(
				await locateBytes(
					await cfbBytes([{ path: ["Workbook"], bytes: latin1("x") }, ...storageEntries("_VBA_PROJECT_CUR", streams), ...extra])
				)
			).projectDigest
		const base = await digest()
		const changed = new Map(STREAMS)
		const project = STREAMS.get("PROJECT") ?? new Uint8Array(0)

		changed.set("PROJECT", concat(project.subarray(0, project.length - 1), Uint8Array.of(project[project.length - 1]! ^ 1)))

		expect(await digest()).toBe(base)
		expect(await digest([{ path: ["_VBA_PROJECT_CUR", "\u0005DigitalSignature"], bytes: Uint8Array.of(5) }])).toBe(base)
		expect(await digest([], changed)).not.toBe(base)
		expect(await digest([{ path: ["_VBA_PROJECT_CUR", "VBA", "Extra"], bytes: new Uint8Array(0) }])).not.toBe(base)
	})

	it("finds no project without the storage or without a known main stream", async () => {
		expect(await locateBytes(await binaryFile("Workbook", undefined))).toEqual({ kind: "none" })
		expect(await locateBytes(await binaryFile("WordDocument", "_VBA_PROJECT_CUR"))).toEqual({ kind: "none" })
		expect(await locateBytes(await binaryFile("Other", "Macros"))).toEqual({ kind: "none" })
	})

	it("refuses a storage whose streams together pass the project cap", async () => {
		const bytes = await binaryFile("WordDocument", "Macros", [
			{ path: ["Macros", "Big"], bytes: new Uint8Array(MACRO_PROJECT_LIMITS.projectBytes - 10) }
		])

		expect(await locateBytes(bytes)).toMatchObject({ kind: "unreadable", container: "doc" })
	})
})

// --- .ppt ---

function header(type: number, length: number, instance = 0, version = 0): Uint8Array {
	return concat(u16((instance << 4) | version), u16(type), u32(length))
}

function atom(type: number, data: Uint8Array, instance = 0): Uint8Array {
	return concat(header(type, data.length, instance), data)
}

function container(type: number, ...children: readonly Uint8Array[]): Uint8Array {
	const body = concat(...children)

	return concat(header(type, body.length, 0, 0xf), body)
}

interface PptOptions {
	// The ExOleObjStg record; a compressed one of the project when absent.
	readonly storage?: Uint8Array
	readonly vbaPersistId?: number
	readonly withVbaInfo?: boolean
	readonly encrypted?: boolean
	readonly loop?: boolean
}

async function pptStorageAtom(project: Uint8Array, compressed: boolean): Promise<Uint8Array> {
	return compressed ? atom(0x1011, concat(u32(project.length), zlibSync(project)), 1) : atom(0x1011, project, 0)
}

async function pptFile(options: PptOptions = {}): Promise<Uint8Array> {
	const storage = options.storage ?? (await pptStorageAtom(await vbaProjectBin(STREAMS), true))
	const vbaInfo = container(0x03ff, atom(0x0400, concat(u32(options.vbaPersistId ?? 2), u32(1), u32(2))))
	const docInfo = container(0x07d0, ...(options.withVbaInfo === false ? [] : [atom(0x0fc9, u32(0)), vbaInfo]))
	const document = container(0x03e8, atom(0x03e9, new Uint8Array(40)), docInfo)
	const storageOffset = document.length
	const directoryOffset = storageOffset + storage.length
	const directory = atom(0x1772, concat(u32((2 << 20) | 1), u32(0), u32(storageOffset)))
	const editOffset = directoryOffset + directory.length
	const edit = atom(
		0x0ff5,
		concat(u32(1), u32(0x03000000), u32(options.loop === true ? editOffset : 0), u32(directoryOffset), u32(1), u32(3), u16(1), u16(0))
	)
	const user = atom(
		0x0ff6,
		concat(u32(0x14), u32(options.encrypted === true ? 0xf3d1c4df : 0xe391c05f), u32(editOffset), new Uint8Array(8))
	)

	return cfbBytes([
		{ path: ["PowerPoint Document"], bytes: concat(document, storage, directory, edit) },
		{ path: ["Current User"], bytes: user }
	])
}

// A zlib stream as PowerPoint 2016 and later leave it: ended by a sync flush, without a final block or an Adler-32.
function syncFlushed(data: Uint8Array): Uint8Array {
	return new Uint8Array(deflateSync(data, { finishFlush: constants.Z_SYNC_FLUSH }))
}

function zlibOfZeros(bytes: number): Uint8Array {
	const out: Uint8Array[] = []
	const deflater = new Zlib({ level: 1 }, chunk => out.push(chunk))
	const zeros = new Uint8Array(MB)

	for (let done = 0; done < bytes; done += MB) {
		deflater.push(zeros.subarray(0, Math.min(MB, bytes - done)), done + MB >= bytes)
	}

	return concat(...out)
}

describe("locateCfb: .ppt", () => {
	it("locates the compressed embedded project the VBAInfoAtom names", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const source = located(await locateBytes(await pptFile()))

		expect(source.container).toBe("ppt")
		expect(source.projectDigest).toBe(sha256(bin))
		expect(source.signatures).toEqual([])
		await expectReadable(source)
	})

	it("locates a stored (uncompressed) embedded project", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const source = located(await locateBytes(await pptFile({ storage: await pptStorageAtom(bin, false) })))

		expect(source.projectDigest).toBe(sha256(bin))
		await expectReadable(source)
	})

	it("locates a project whose zlib stream ends in a sync flush, at exactly its declared size", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const body = syncFlushed(bin)
		const locate = async (declared: number, bytes: Uint8Array): Promise<MacroLocation> =>
			locateBytes(await pptFile({ storage: atom(0x1011, concat(u32(declared), bytes), 1) }))
		const source = located(await locate(bin.length, body))

		expect(source.projectDigest).toBe(sha256(bin))
		await expectReadable(source)

		for (const [declared, bytes] of [
			[bin.length + 1, body],
			[bin.length - 1, body],
			[bin.length, body.subarray(0, body.length - 1)],
			// Cut inside, the marker kept.
			[bin.length, concat(body.subarray(0, body.length >> 1), body.subarray(body.length - 4))]
		] as const) {
			expect(await locate(declared, bytes)).toMatchObject({ kind: "unreadable", container: "ppt" })
		}
	})

	it("finds no project without a VBAInfoAtom or with persistIdRef 0", async () => {
		expect(await locateBytes(await pptFile({ withVbaInfo: false }))).toEqual({ kind: "none" })
		expect(await locateBytes(await pptFile({ vbaPersistId: 0 }))).toEqual({ kind: "none" })
	})

	it("reports encrypted files, looping edit chains and dangling persist ids as unreadable", async () => {
		for (const options of [{ encrypted: true }, { loop: true }, { vbaPersistId: 7 }] satisfies PptOptions[]) {
			expect(await locateBytes(await pptFile(options))).toMatchObject({ kind: "unreadable", container: "ppt" })
		}
	})

	it("refuses persist directories that together pass the cap, however they overlap", async () => {
		// 4096 edits, each naming its own PersistDirectoryAtom; the headers sit 8 bytes apart and every directory runs to
		// the end of the region, so each is about 8 MB of the same bytes. Summed, they pass the cap at the second one;
		// read and scanned one by one they took seconds per id lookup.
		const count = 4096
		const tail = 8 * MB - 8 * count
		const region = new Uint8Array(8 * count + tail)

		for (let k = 0; k < count; k++) {
			region.set(header(0x1772, 8 * (count - 1 - k) + tail), 8 * k)
		}

		const edits: Uint8Array[] = []

		for (let k = 0; k < count; k++) {
			const next = k + 1 < count ? region.length + 36 * (k + 1) : 0

			edits.push(atom(0x0ff5, concat(u32(1), u32(0x03000000), u32(next), u32(8 * k), u32(1), u32(3), u16(1), u16(0))))
		}

		const user = atom(0x0ff6, concat(u32(0x14), u32(0xe391c05f), u32(region.length), new Uint8Array(8)))
		const bytes = await cfbBytes([
			{ path: ["PowerPoint Document"], bytes: concat(region, ...edits) },
			{ path: ["Current User"], bytes: user }
		])
		const started = performance.now()

		expect(await locateBytes(bytes)).toMatchObject({
			kind: "unreadable",
			container: "ppt",
			reason: "The presentation's persist directories are larger than the limit"
		})
		expect(performance.now() - started).toBeLessThan(2000)
	})

	it("stops a zlib bomb at the 32 MB inflate cap", { timeout: 30_000 }, async () => {
		const bomb = zlibOfZeros(MACRO_PROJECT_LIMITS.pptInflateOutput + 8 * MB)
		// The declared size is a lie far past the cap: it bounds the inflate, it is never allocated.
		const storage = atom(0x1011, concat(u32(0xffffffff), bomb), 1)

		expect(await locateBytes(await pptFile({ storage }))).toMatchObject({ kind: "unreadable", container: "ppt" })
	})

	it("stops at the declared size when it is below the cap", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const storage = atom(0x1011, concat(u32(bin.length - 1), zlibSync(bin)), 1)

		expect(await locateBytes(await pptFile({ storage }))).toMatchObject({ kind: "unreadable" })
	})
})

describe("inflateBounded", () => {
	it("inflates up to the limit exactly and refuses one byte more", () => {
		const data = Uint8Array.from({ length: 10_000 }, (_, k) => k % 251)
		const compressed = zlibSync(data)

		expect(inflateBounded(compressed, data.length)).toEqual(data)
		expect(inflateBounded(compressed, data.length - 1)).toBeUndefined()
	})

	it("stops a bomb at the limit without inflating the rest", { timeout: 30_000 }, () => {
		expect(
			inflateBounded(zlibOfZeros(MACRO_PROJECT_LIMITS.pptInflateOutput + MB), MACRO_PROJECT_LIMITS.pptInflateOutput)
		).toBeUndefined()
		expect(inflateBounded(zlibOfZeros(MACRO_PROJECT_LIMITS.pptInflateOutput), MACRO_PROJECT_LIMITS.pptInflateOutput)?.length).toBe(
			MACRO_PROJECT_LIMITS.pptInflateOutput
		)
	})

	it("takes a stream ended by a sync flush only at its declared size", () => {
		const data = Uint8Array.from({ length: 10_000 }, (_, k) => k % 251)
		const compressed = syncFlushed(data)

		expect(inflateBounded(compressed, 20_000, data.length)).toEqual(data)
		expect(inflateBounded(compressed, 20_000)).toBeUndefined()
		expect(inflateBounded(compressed, 20_000, data.length + 1)).toBeUndefined()
		expect(inflateBounded(compressed, data.length - 1, data.length)).toBeUndefined()
	})

	it("refuses damaged data", () => {
		const compressed = zlibSync(latin1("hello hello hello hello"))

		expect(inflateBounded(compressed.subarray(0, 6), 1000)).toBeUndefined()
		expect(inflateBounded(compressed.subarray(0, compressed.length - 1), 1000)).toBeUndefined()
		expect(
			inflateBounded(
				concat(compressed.subarray(0, compressed.length - 1), Uint8Array.of(compressed[compressed.length - 1]! ^ 1)),
				1000
			)
		).toBeUndefined()
		expect(inflateBounded(Uint8Array.of(1, 2, 3, 4, 5, 6), 1000)).toBeUndefined()
	})
})

// --- Any file ---

describe("locateMacroProject", () => {
	it("tells OOXML, ODF and compound files apart", async () => {
		const bin = await vbaProjectBin(STREAMS)
		const ooxml = zipSync({
			"[Content_Types].xml": CONTENT_TYPES,
			"_rels/.rels": rels([OFFICE_DOCUMENT, "xl/workbook.xml"]),
			"xl/workbook.xml": latin1("<workbook/>"),
			"xl/_rels/workbook.xml.rels": rels([VBA_PROJECT, "vbaProject.bin"]),
			"xl/vbaProject.bin": bin
		})

		expect(located(await locateMacroProject(bytesSource(ooxml))).container).toBe("ooxml")
		expect(located(await locateMacroProject(bytesSource(await binaryFile("WordDocument", "Macros")))).container).toBe("doc")
		expect(located(await locateMacroProject(bytesSource(await pptFile()))).container).toBe("ppt")
	})

	it("locates ODF Basic, Dialogs and Scripts entries and the macro signature", async () => {
		const module = latin1('<script:module script:name="Module1" script:language="StarBasic">Sub Main\nEnd Sub</script:module>')
		const signature = latin1("<document-signatures/>")
		const odf = zipSync({
			mimetype: latin1("application/vnd.oasis.opendocument.text"),
			"content.xml": latin1("<office:document-content/>"),
			"Basic/script-lc.xml": latin1("<library:libraries/>"),
			"Basic/Standard/Module1.xml": module,
			"Basic/Standard/": new Uint8Array(0),
			"Scripts/python/hello.py": latin1("print(1)"),
			"META-INF/macrosignatures.xml": signature
		})
		const source = located(await locateMacroProject(bytesSource(odf)))

		expect(source.container).toBe("odf")
		expect([...source.paths].sort()).toEqual(["Basic/Standard/Module1.xml", "Basic/script-lc.xml", "Scripts/python/hello.py"])
		expect(await source.read("Basic/Standard/Module1.xml")).toEqual(module)
		expect(await source.read("content.xml")).toBeUndefined()
		expect(source.signatures).toEqual([{ format: "odf", bytes: signature }])
		expect(source.projectDigest).toMatch(/^[0-9a-f]{64}$/)

		const plain = zipSync({ mimetype: latin1("application/vnd.oasis.opendocument.text"), "content.xml": latin1("<x/>") })

		expect(await locateMacroProject(bytesSource(plain))).toEqual({ kind: "none" })
	})

	it("finds nothing in other bytes and calls damaged containers unreadable without throwing", async () => {
		expect(await locateMacroProject(bytesSource(latin1("plain text, not a document")))).toEqual({ kind: "none" })
		expect(await locateMacroProject(bytesSource(new Uint8Array(0)))).toEqual({ kind: "none" })
		expect((await locateMacroProject(bytesSource(concat(latin1("PK\u0003\u0004"), new Uint8Array(100))))).kind).toBe("unreadable")

		const cfb = await binaryFile("WordDocument", "Macros")

		expect((await locateMacroProject(bytesSource(cfb.subarray(0, 600)))).kind).toBe("unreadable")
	})
})

// --- Corpus ---

const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "corpus", "catalogue.json"), "utf8")) as {
	files: { path: string }[]
}
// The macros count sits under a family-specific key ("features", "streams"...): any occurrence counts.
const macroFiles = catalogue.files
	.filter(file => JSON.stringify(file).includes('"macros":1'))
	.map(file => file.path)
	.filter(path => existsSync(join(CORPUS_DIR, path)))

describe.skipIf(macroFiles.length === 0)("corpus files with macros", () => {
	it("locate without throwing, and every located VBA project reads", { timeout: 120_000 }, async () => {
		const problems: string[] = []

		for (const path of macroFiles) {
			const location = await locateMacroProject(bytesSource(new Uint8Array(readFileSync(join(CORPUS_DIR, path)))))

			if (location.kind !== "located") {
				problems.push(`${path}: ${location.kind === "unreadable" ? location.reason : "none"}`)

				continue
			}

			if (location.source.container !== "odf") {
				const result = await readOvbaProject(location.source)

				if (!result.ok) {
					problems.push(`${path}: ${result.reason}`)
				}
			}
		}

		expect(problems).toEqual([])
	})
})
