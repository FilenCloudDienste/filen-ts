import type { DocDecryption } from "../../doc/decrypt"
import { DocError } from "../../doc/errors"
import { convertDocToDocx, docxPackage, type ProtectionKeyHash } from "../../doc/toDocx/index"
import { nativeDeflate } from "../../docx/write/zip"
import {
	addRelationships,
	bytesSource,
	CONTENT_TYPES_PART,
	editContentTypes,
	memorySink,
	parseContentTypes,
	parseRelationships,
	partKey,
	writeZip,
	ZipArchive,
	type ContentTypes,
	type Relationships,
	type ZipEntry,
	type ZipPlanItem
} from "../../opc/index"
import { isRtf, readRtf, type RtfReadResult } from "../../rtf/reader"
import { translateOdt } from "../../odt/translate"
import type { OdtTranslation } from "../../odt/types"
import { RtfAborted, jobOf, turn, type RtfJob, type RtfTurns } from "../../rtf/turns"
import { standaloneParts } from "./odtPackage"
import { LossyCounts, TextConversionError, type TextLossyKind, type TextRefusalReason } from "./report"
import { relsName, STORY } from "./shared"

// OpenDocument text, RTF and Word 97–2003 documents as .docx: each written from the translation the viewer opens
// (the ODT translator's, the RTF reader's, the Word binary converter's), which is a complete WordprocessingML
// package, so nothing is parsed or serialized a second time.

export interface ToDocxOptions {
	readonly turns?: RtfTurns | undefined
	readonly decryption?: DocDecryption | undefined
	readonly protectionKey?: ((verifier: number) => Promise<ProtectionKeyHash>) | undefined
}

export interface ToDocxResult {
	readonly bytes: Uint8Array
	readonly lossy: LossyCounts
}

const STORED = /\.(?:png|jpe?g|gif|webp|tiff?|emf|wmf|bmp|svg)$/iu

// `<w:r w:rsidR="XXXXXXXX">`: the ODT translator names the content.xml offset of the source span a run came from
// on its runs (for the ODT writer, which reads its style back from it). An internal offset is no revision session
// id: it is never written into a .docx. The translator writes it as the start tag's
// only attribute, upper-case hex, eight digits; character data cannot hold "<" (escaped), so the start tag is
// matched exactly.
const ORIGIN_OPEN = new TextEncoder().encode('<w:r w:rsidR="')
const ORIGIN_LENGTH = ORIGIN_OPEN.length + 8 + 2

function isOrigin(bytes: Uint8Array, at: number): boolean {
	for (let k = 1; k < ORIGIN_OPEN.length; k++) if (bytes[at + k] !== ORIGIN_OPEN[k]) return false

	const hex = at + ORIGIN_OPEN.length

	for (let k = 0; k < 8; k++) {
		const byte = bytes[hex + k] ?? 0

		if (!((byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46))) return false
	}

	return bytes[hex + 8] === 0x22 && bytes[hex + 9] === 0x3e
}

// The part with every origin start tag written `<w:r>`; the same array when it has none.
export function withoutOrigins(bytes: Uint8Array): Uint8Array {
	let out: Uint8Array | undefined
	let written = 0
	let copied = 0

	for (let at = bytes.indexOf(0x3c); at >= 0 && at + ORIGIN_LENGTH <= bytes.length; at = bytes.indexOf(0x3c, at + 1)) {
		if (bytes[at + 1] !== 0x77 || !isOrigin(bytes, at)) continue

		out ??= new Uint8Array(bytes.length)
		out.set(bytes.subarray(copied, at + 4), written)
		written += at + 4 - copied
		out[written++] = 0x3e
		copied = at + ORIGIN_LENGTH
		at = copied - 1
	}

	if (out === undefined) return bytes

	out.set(bytes.subarray(copied), written)

	return out.subarray(0, written + bytes.length - copied)
}

function rethrow(error: unknown): never {
	if (error instanceof RtfAborted) throw new TextConversionError("aborted", "aborted")
	if (error instanceof TextConversionError) throw error

	throw new TextConversionError("corrupt", error instanceof Error ? `${error.name}: ${error.message}` : String(error))
}

// `source`: the archive "copy" items are copied from.
async function zipped(items: ZipPlanItem[], job: RtfJob | undefined, source: Uint8Array | null = null): Promise<Uint8Array> {
	const sink = memorySink()
	const deflate = nativeDeflate()

	await writeZip({ items }, source === null ? null : bytesSource(source), sink, {
		level: 6,
		...(deflate === undefined ? {} : { deflate }),
		...(job === undefined ? {} : { slicing: job.aborting })
	})

	return sink.bytes()
}

export async function translationDocx(translation: OdtTranslation, lossy: LossyCounts, job: RtfJob | undefined): Promise<Uint8Array> {
	const parts = new Map<string, Uint8Array>()

	for (const [name, part] of translation.parts) {
		const read = part instanceof Uint8Array ? part : await part.read()

		parts.set(name, STORY.test(name) ? withoutOrigins(read) : read)
	}

	await turn(job)
	standaloneParts(parts, lossy)
	await turn(job)

	return zipped(
		[...parts].map(([name, bytes]) => ({ kind: "data", name, bytes, compress: !STORED.test(name) })),
		job
	)
}

// A WordprocessingML package the ODT translator made, as the document editor edited it (the parts the docx writer
// wrote over the translation), as a standalone .docx: what odtToDocx does to the translation itself.
export async function odtTranslationToDocx(source: Uint8Array, options: ToDocxOptions): Promise<ToDocxResult> {
	const job = jobOf(options.turns)

	try {
		let archive: ZipArchive

		try {
			archive = await ZipArchive.open(bytesSource(source))
		} catch (error) {
			throw new TextConversionError("notSource", error instanceof Error ? error.message : String(error))
		}

		if (archive.get("word/document.xml") === undefined)
			throw new TextConversionError("notSource", "the package has no word/document.xml")

		const parts = new Map<string, Uint8Array>()

		for (const entry of archive.entries) {
			if (entry.name.endsWith("/")) continue

			await turn(job)

			const read = await archive.read(entry)

			parts.set(entry.name, STORY.test(entry.name) ? withoutOrigins(read) : read)
		}

		const lossy = new LossyCounts()

		standaloneParts(parts, lossy)
		await turn(job)

		return {
			bytes: await zipped(
				[...parts].map(([name, bytes]) => ({ kind: "data", name, bytes, compress: !STORED.test(name) })),
				job
			),
			lossy
		}
	} catch (error) {
		return rethrow(error)
	}
}

const ODF_REFUSALS: Readonly<Record<string, TextRefusalReason>> = {
	encrypted: "encrypted",
	notZip: "notSource",
	compoundFile: "notSource",
	notOdf: "notSource",
	wrongKind: "notSource",
	tooLarge: "tooLarge",
	invalidPackage: "corrupt",
	malformed: "corrupt"
}

export async function odtToDocx(source: Uint8Array, options: ToDocxOptions): Promise<ToDocxResult> {
	const job = jobOf(options.turns)

	try {
		const translated = await translateOdt(bytesSource(source), job === undefined ? {} : { slicing: job.aborting })

		if (!translated.ok) throw new TextConversionError(ODF_REFUSALS[translated.reason] ?? "corrupt", translated.message)

		const lossy = new LossyCounts()

		for (const [reason, count] of translated.translation.lossy) lossy.add(reason, count)

		return { bytes: await translationDocx(translated.translation, lossy, job), lossy }
	} catch (error) {
		return rethrow(error)
	}
}

const RTF_KINDS: Readonly<Record<string, TextLossyKind>> = {
	destination: "rtfDestination",
	shape: "rtfShape",
	shapeGroup: "rtfShapeGroup",
	textbox: "rtfTextbox",
	drawingObject: "rtfDrawingObject",
	object: "rtfObject",
	math: "rtfMath",
	formField: "rtfFormField",
	picture: "rtfPicture",
	tooDeep: "rtfTooDeep",
	word: "rtfWord",
	unclosedGroup: "rtfUnclosedGroup",
	trailing: "rtfTrailing"
}

// What a .docx of an RTF file lacks, from what its reader kept aside.
export function rtfLossy(read: Pick<RtfReadResult, "preserved" | "unsupportedCodepages" | "truncatedBinary">): LossyCounts {
	const lossy = new LossyCounts()

	for (const preserved of read.preserved) lossy.add(RTF_KINDS[preserved.kind] ?? "rtfDestination")

	lossy.add("rtfCodepage", read.unsupportedCodepages.length)

	if (read.truncatedBinary) lossy.add("rtfTruncatedBinary")

	return lossy
}

export async function rtfToDocx(source: Uint8Array, options: ToDocxOptions): Promise<ToDocxResult> {
	try {
		const read = await readRtf(source, options.turns === undefined ? {} : { turns: options.turns })

		if (!read.ok) throw new TextConversionError("notSource", "not an RTF file")

		const lossy = rtfLossy(read)

		// The reader's package is a complete .docx, deflated where the platform deflates natively.
		return { bytes: read.docx, lossy }
	} catch (error) {
		return rethrow(error)
	}
}

const DOC_REFUSALS: Readonly<Record<string, TextRefusalReason>> = {
	notWordBinary: "notSource",
	encryptedPackage: "encrypted",
	badSignature: "notSource",
	legacyVersion: "legacyVersion",
	encrypted: "encrypted",
	wrongPassword: "wrongPassword",
	corrupt: "corrupt",
	tooLarge: "tooLarge"
}

// A ".doc" that is an RTF file (Word saves RTF under .doc) converts as RTF; one that is a WordprocessingML package
// (a renamed .docx) is that package already.
export async function docToDocx(source: Uint8Array, options: ToDocxOptions): Promise<ToDocxResult> {
	if (isRtf(source)) return rtfToDocx(source, options)
	if (source[0] === 0x50 && source[1] === 0x4b) {
		const word = await wordPackage(source)

		if (word !== undefined) {
			try {
				return await asDocx(source, word, options)
			} catch (error) {
				return rethrow(error)
			}
		}
	}

	try {
		if (options.turns?.signal.aborted === true) throw new RtfAborted()

		const result = await convertDocToDocx(bytesSource(source), {
			...(options.decryption === undefined ? {} : { decryption: options.decryption }),
			...(options.protectionKey === undefined ? {} : { protectionKey: options.protectionKey })
		})

		const lossy = new LossyCounts()

		// Without a hasher the converter reports a password on the editing restrictions as passwordProtection.
		for (const item of result.notConverted) lossy.add(item.kind, item.count)

		const deflate = nativeDeflate()

		return { bytes: await docxPackage(result.parts, deflate === undefined ? {} : { deflate }), lossy }
	} catch (error) {
		if (error instanceof DocError) throw new TextConversionError(DOC_REFUSALS[error.code] ?? "corrupt", error.message, error.encryption)

		return rethrow(error)
	}
}

const DOCUMENT_MAIN = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
// Main parts of a macro-enabled document, a template and a macro-enabled template (ECMA-376 Part 1 §11.3.10, [MS-OFFMACRO2]).
const OTHER_MAINS = new Set([
	"application/vnd.ms-word.document.macroenabled.main+xml",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
	"application/vnd.ms-word.template.macroenabledtemplate.main+xml"
])
const VBA_PROJECT = "http://schemas.microsoft.com/office/2006/relationships/vbaProject"
const VBA_PART = /vbaProject/iu
const CONTENT_TYPES = partKey(CONTENT_TYPES_PART)
const ROOT_RELS = "_rels/.rels"
// Transitional and Strict (ECMA-376 Part 1 §11.3.10, ISO/IEC 29500-1 Strict).
const OFFICE_DOCUMENT: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
	"http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument"
])
// On a part key (see partKey), so a .rels part stored under any case or percent-encoding of its name is found.
const RELS_PART = /^(.*?)_rels\/([^/]*)\.rels$/u

// A WordprocessingML package: its archive, its main part (the package's officeDocument relationship, by part key) and
// content types, and its entries by part key (OPC names compare case-insensitively, percent-decoded).
interface WordPackage {
	readonly archive: ZipArchive
	readonly main: string
	readonly types: ContentTypes
	readonly typesBytes: Uint8Array
	readonly byKey: ReadonlyMap<string, ZipEntry>
}

async function wordPackage(source: Uint8Array): Promise<WordPackage | undefined> {
	try {
		const archive = await ZipArchive.open(bytesSource(source))
		const byKey = new Map<string, ZipEntry>()

		for (const entry of archive.entries) {
			const key = partKey(entry.name)

			if (!byKey.has(key)) byKey.set(key, entry)
		}

		const rootRels = byKey.get(ROOT_RELS)
		const typesEntry = byKey.get(CONTENT_TYPES)

		if (rootRels === undefined || typesEntry === undefined) return undefined

		const office = parseRelationships(await archive.read(rootRels), "").all.find(
			item => OFFICE_DOCUMENT.has(item.type) && item.partName !== undefined
		)
		const main = office?.partName === undefined ? undefined : partKey(office.partName)

		if (main === undefined || !byKey.has(main)) return undefined

		const typesBytes = await archive.read(typesEntry)
		const types = parseContentTypes(typesBytes)
		const mainType = (types.typeOf(main) ?? "").toLowerCase()

		return mainType === DOCUMENT_MAIN || OTHER_MAINS.has(mainType) ? { archive, main, types, typesBytes, byKey } : undefined
	} catch {
		return undefined
	}
}

// A WordprocessingML package renamed .doc, as a .docx: a macro-enabled document's or a template's main part typed as a
// document's, its macros (the VBA project its main part relates, and what that relates) left out and counted. A
// .docx is its own bytes. The .rels parts and [Content_Types].xml are read with the XML parser (any prefix, quote,
// entity or element form) and edited in place, so everything else in them stays byte for byte.
async function asDocx(source: Uint8Array, word: WordPackage, options: ToDocxOptions): Promise<ToDocxResult> {
	const { archive, main, types, typesBytes, byKey } = word
	const job = jobOf(options.turns)
	const lossy = new LossyCounts()
	const replaced = new Map<string, Uint8Array>()
	// Every part's internal relationships, by the key (partKey) of the part that holds them ("" the package's).
	const related = new Map<string, Relationships>()
	const relsEntries: { entry: ZipEntry; owner: string; key: string }[] = []
	let documentRels: { entry: ZipEntry; bytes: Uint8Array } | undefined

	for (const entry of archive.entries) {
		const match = RELS_PART.exec(partKey(entry.name))

		if (match === null) continue

		const key = `${match[1] ?? ""}${match[2] ?? ""}`
		// The source the targets resolve against: the key, its literal "%" escaped so partKey decodes a target once.
		const owner = key.replaceAll("%", "%25")

		relsEntries.push({ entry, owner, key })

		if (key === main && documentRels === undefined) {
			documentRels = { entry, bytes: await archive.read(entry) }
			related.set(key, parseRelationships(documentRels.bytes, owner))
		}
	}

	const vba = (related.get(main)?.all ?? []).filter(item => item.type === VBA_PROJECT)
	const macros = vba.length
	const retyped = OTHER_MAINS.has((types.typeOf(main) ?? "").toLowerCase())

	// A .docx as it is: no other part's relationships are read, so a quirky one it never touches does not refuse it.
	if (!retyped && macros === 0) return { bytes: source, lossy }

	// The whole relationship graph only matters for finding what only the macros relate.
	if (macros > 0)
		for (const { entry, owner, key } of relsEntries)
			if (!related.has(key)) related.set(key, parseRelationships(await archive.read(entry), owner))

	const targets = (relationships: Relationships | undefined): string[] =>
		(relationships?.all ?? []).flatMap(item => (item.partName === undefined ? [] : [partKey(item.partName)]))
	// The VBA projects and what they relate, transitively: what the macros are.
	const reached = new Set<string>()

	for (const item of vba) {
		if (item.partName === undefined) continue

		const stack = [partKey(item.partName)]

		for (let name = stack.pop(); name !== undefined; name = stack.pop()) {
			if (reached.has(name)) continue
			if (name === main || name === CONTENT_TYPES || name.endsWith(".rels"))
				throw new TextConversionError("corrupt", `A VBA project relates ${name}.`)

			reached.add(name)
			for (const target of targets(related.get(name))) stack.push(target)
		}
	}

	// Left out: what only the macros relate; a part anything else relates stays.
	const kept = new Set<string>()

	for (const [owner, relationships] of related)
		if (!reached.has(owner))
			for (const item of relationships.all)
				if (item.partName !== undefined && !(owner === main && item.type === VBA_PROJECT)) kept.add(partKey(item.partName))

	const removed = new Set<string>()

	for (const name of reached)
		if (!kept.has(name)) {
			removed.add(name)
			removed.add(relsName(name))
		}

	if (macros > 0 && documentRels !== undefined) {
		lossy.add("macros", macros)
		replaced.set(documentRels.entry.name, addRelationships(documentRels.bytes, [], new Set(vba.map(item => item.id))).bytes)
	}

	// A Default typing VBA projects goes only when no part left relies on it (one without an Override).
	const relied = new Set<string>()

	for (const key of byKey.keys()) {
		if (removed.has(key) || types.overrides.has(key) || (retyped && key === main)) continue

		const dot = key.lastIndexOf(".")

		if (dot > key.lastIndexOf("/")) relied.add(key.slice(dot + 1))
	}

	const typesName = byKey.get(CONTENT_TYPES)?.name ?? CONTENT_TYPES_PART
	const mainName = byKey.get(main)?.name ?? main

	replaced.set(
		typesName,
		editContentTypes(typesBytes, {
			overrides: retyped ? [{ partName: mainName, contentType: DOCUMENT_MAIN }] : [],
			removeOverrideKeys: [...types.overrides.keys()].filter(key => removed.has(key)),
			removeDefaultKeys: [...types.defaults].flatMap(([extension, type]) =>
				VBA_PART.test(type) && !relied.has(extension) ? [extension] : []
			)
		})
	)
	await turn(job)

	const items: ZipPlanItem[] = archive.entries
		.filter(entry => !removed.has(partKey(entry.name)))
		.map(entry => {
			const bytes = replaced.get(entry.name)

			return bytes === undefined
				? { kind: "copy", entry }
				: { kind: "data", name: entry.name, bytes, compress: true, template: entry }
		})

	return { bytes: await zipped(items, job, source), lossy }
}
