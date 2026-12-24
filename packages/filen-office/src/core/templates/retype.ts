import {
	BytePieces,
	CONTENT_TYPES_PART,
	RELATIONSHIPS_NAMESPACE,
	ZipArchive,
	bytesSource,
	editContentTypes,
	memorySink,
	parseContentTypes,
	parseRelationships,
	partKey,
	relationshipsPartName,
	writeZip,
	type ContentTypes,
	type Relationships,
	type ZipEntry,
	type ZipPlanItem
} from "../opc/index"
import { ENCRYPTED_PACKAGE, MANIFEST_PATH } from "../odf/manifest"
import { canonicalAttributes, elementName } from "../odf/tree"
import { Namespaces, XmlEditor, decodeUtf8, encodeUtf8, parseXml, type XmlDocument } from "../xml/index"

// A document made from a template, or a template saved from a document: the same package with only the type that
// says which it is changed. Office Open XML: the main part's content type (ECMA-376 Part 1 §11.3.10, §12.3, §13.3;
// [MS-OFFMACRO2] for the macro-enabled ones). OpenDocument: the mimetype stream and the manifest's root entry
// (ODF 1.3 Part 2 §3.3, §4.3; Part 1 §3.2 lists the template media types). Digital signatures are left out: they
// cover the types that change (an OPC signature Reference names its part's content type, ECMA-376 Part 2 §13.2.4;
// an ODF document or macro signature covers the manifest). Every other entry is copied as stored.

export type PackageRole = "document" | "template"

interface RoleType {
	readonly document: { readonly type: string; readonly extension: string }
	readonly template: { readonly type: string; readonly extension: string }
}

const OOXML_TYPES: readonly RoleType[] = [
	{
		document: { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml", extension: "docx" },
		template: { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml", extension: "dotx" }
	},
	{
		document: { type: "application/vnd.ms-word.document.macroEnabled.main+xml", extension: "docm" },
		template: { type: "application/vnd.ms-word.template.macroEnabledTemplate.main+xml", extension: "dotm" }
	},
	{
		document: { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml", extension: "xlsx" },
		template: { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml", extension: "xltx" }
	},
	{
		document: { type: "application/vnd.ms-excel.sheet.macroEnabled.main+xml", extension: "xlsm" },
		template: { type: "application/vnd.ms-excel.template.macroEnabled.main+xml", extension: "xltm" }
	},
	{
		document: { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml", extension: "pptx" },
		template: { type: "application/vnd.openxmlformats-officedocument.presentationml.template.main+xml", extension: "potx" }
	},
	{
		document: { type: "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml", extension: "pptm" },
		template: { type: "application/vnd.ms-powerpoint.template.macroEnabled.main+xml", extension: "potm" }
	}
]

const ODF_TYPES: readonly RoleType[] = [
	{
		document: { type: "application/vnd.oasis.opendocument.text", extension: "odt" },
		template: { type: "application/vnd.oasis.opendocument.text-template", extension: "ott" }
	},
	{
		document: { type: "application/vnd.oasis.opendocument.spreadsheet", extension: "ods" },
		template: { type: "application/vnd.oasis.opendocument.spreadsheet-template", extension: "ots" }
	},
	{
		document: { type: "application/vnd.oasis.opendocument.presentation", extension: "odp" },
		template: { type: "application/vnd.oasis.opendocument.presentation-template", extension: "otp" }
	},
	{
		document: { type: "application/vnd.oasis.opendocument.graphics", extension: "odg" },
		template: { type: "application/vnd.oasis.opendocument.graphics-template", extension: "otg" }
	}
]

// Transitional and Strict (ECMA-376 Part 1 §11.3.10, ISO/IEC 29500-1 Strict).
const OFFICE_DOCUMENT: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
	"http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument"
])
const ROOT_RELS = "_rels/.rels"
// ECMA-376 Part 2 §13.2.1, §13.2.3.
const SIGNATURE_ORIGIN = "http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin"
const SIGNATURE_PART_TYPES: ReadonlySet<string> = new Set([
	"application/vnd.openxmlformats-package.digital-signature-origin",
	"application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml",
	"application/vnd.openxmlformats-package.digital-signature-certificate"
])
// ODF 1.3 Part 2 §5.2: document and macro signatures; both cover META-INF/manifest.xml, which the retype rewrites.
const ODF_SIGNATURES: ReadonlySet<string> = new Set(["META-INF/documentsignatures.xml", "META-INF/macrosignatures.xml"])
const MIMETYPE = "mimetype"
const MANIFEST_NAMESPACE = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"
// A mimetype stream longer than this is not one (media types are short).
const MAX_MIMETYPE = 256

// Media types compare case-insensitively (RFC 6838 §4.2).
function lookup(table: readonly RoleType[], type: string): { readonly pair: RoleType; readonly role: PackageRole } | undefined {
	const lower = type.trim().toLowerCase()

	for (const pair of table) {
		if (pair.document.type.toLowerCase() === lower) return { pair, role: "document" }
		if (pair.template.type.toLowerCase() === lower) return { pair, role: "template" }
	}

	return undefined
}

export interface RetypedPackage {
	readonly bytes: Uint8Array
	// The extension the package's type has now ("docx", "dotx", "odt", "ott"...).
	readonly extension: string
	// The package already had that role: `bytes` is the input.
	readonly unchanged: boolean
}

// `bytes` as a document or as a template; undefined when it is not an Office Open XML or OpenDocument package whose
// type has a document and a template form (an encrypted Office file, a .doc, a damaged zip), or an OpenDocument package
// encrypted as a whole that has the other role.
export async function retypePackage(bytes: Uint8Array, role: PackageRole): Promise<RetypedPackage | undefined> {
	let archive: ZipArchive

	try {
		archive = await ZipArchive.open(bytesSource(bytes))
	} catch {
		return undefined
	}

	try {
		const byKey = new Map<string, ZipEntry>()

		for (const entry of archive.entries) {
			const key = partKey(entry.name)

			if (!byKey.has(key)) byKey.set(key, entry)
		}

		const types = byKey.get(partKey(CONTENT_TYPES_PART))

		if (types !== undefined) return await retypeOpenXml(bytes, archive, byKey, types, role)

		return await retypeOdf(bytes, archive, role)
	} catch {
		return undefined
	}
}

async function retypeOpenXml(
	bytes: Uint8Array,
	archive: ZipArchive,
	byKey: ReadonlyMap<string, ZipEntry>,
	typesEntry: ZipEntry,
	role: PackageRole
): Promise<RetypedPackage | undefined> {
	const rootRels = byKey.get(ROOT_RELS)

	if (rootRels === undefined) return undefined

	const rootRelsBytes = await archive.read(rootRels)
	const packageRelationships = parseRelationships(rootRelsBytes, "")
	const office = packageRelationships.all.find(
		relationship => OFFICE_DOCUMENT.has(relationship.type) && relationship.partName !== undefined
	)
	const mainEntry = office?.partName === undefined ? undefined : byKey.get(partKey(office.partName))

	if (mainEntry === undefined) return undefined

	const typesBytes = await archive.read(typesEntry)
	const contentTypes = parseContentTypes(typesBytes)
	const found = lookup(OOXML_TYPES, contentTypes.typeOf(mainEntry.name) ?? "")

	if (found === undefined) return undefined

	const target = found.pair[role]

	if (found.role === role) return { bytes, extension: target.extension, unchanged: true }

	const signatures = await signatureParts(archive, byKey, packageRelationships, contentTypes)
	const edited = editContentTypes(typesBytes, {
		// An Override for the main part whether its type came from one or from a Default: the other parts a Default
		// types keep their type.
		overrides: [{ partName: mainEntry.name, contentType: target.type }],
		removeOverrideKeys: [...signatures].filter(key => contentTypes.overrides.has(key)),
		removeDefaultKeys: unusedDefaults(archive, signatures, contentTypes)
	})
	const relsEdited = signatures.size === 0 ? undefined : withoutSignatureOrigin(rootRelsBytes)
	const items: ZipPlanItem[] = []

	for (const entry of archive.entries) {
		if (signatures.has(partKey(entry.name))) continue

		items.push(
			entry === typesEntry
				? { kind: "data", name: entry.name, bytes: BytePieces.of([edited]), compress: true, template: entry }
				: entry === rootRels && relsEdited !== undefined
					? { kind: "data", name: entry.name, bytes: BytePieces.of([relsEdited]), compress: true, template: entry }
					: { kind: "copy", entry }
		)
	}

	return { bytes: await zipped(items, archive), extension: target.extension, unchanged: false }
}

// Keys of the signature origin, the signatures and certificates under it, and their relationship parts. Only parts
// typed as signature parts are taken, so a malformed origin pointing at a content part never drops it.
async function signatureParts(
	archive: ZipArchive,
	byKey: ReadonlyMap<string, ZipEntry>,
	packageRelationships: Relationships,
	contentTypes: ContentTypes
): Promise<Set<string>> {
	const dropped = new Set<string>()
	let pending = packageRelationships
		.byType(SIGNATURE_ORIGIN)
		.flatMap(relationship => (relationship.external || relationship.partName === undefined ? [] : [relationship.partName]))

	while (pending.length > 0) {
		const next: string[] = []

		for (const partName of pending) {
			const key = partKey(partName)

			if (dropped.has(key) || !SIGNATURE_PART_TYPES.has((contentTypes.typeOf(partName) ?? "").toLowerCase())) continue

			dropped.add(key)

			const relsName = relationshipsPartName(partName)
			const relsEntry = byKey.get(partKey(relsName))

			if (relsEntry === undefined) continue

			dropped.add(partKey(relsName))

			for (const relationship of parseRelationships(await archive.read(relsEntry), partName).all)
				if (!relationship.external && relationship.partName !== undefined) next.push(relationship.partName)
		}

		pending = next
	}

	return dropped
}

// Defaults only the dropped signature parts used (the origin's ".sigs").
function unusedDefaults(archive: ZipArchive, dropped: ReadonlySet<string>, contentTypes: ContentTypes): string[] {
	if (dropped.size === 0) return []

	const extensionOf = (key: string): string | undefined => {
		const dot = key.lastIndexOf(".")

		return dot > key.lastIndexOf("/") ? key.slice(dot + 1) : undefined
	}
	const candidates = new Set<string>()

	for (const key of dropped) {
		const extension = extensionOf(key)

		if (extension !== undefined && SIGNATURE_PART_TYPES.has((contentTypes.defaults.get(extension) ?? "").toLowerCase()))
			candidates.add(extension)
	}

	for (const entry of archive.entries) {
		const key = partKey(entry.name)

		if (!dropped.has(key)) candidates.delete(extensionOf(key) ?? "")
	}

	return [...candidates]
}

function withoutSignatureOrigin(relsBytes: Uint8Array): Uint8Array {
	const document = parseXml(relsBytes)
	const namespaces = new Namespaces(document)
	const editor = new XmlEditor(document)

	for (let node = document.firstChildElement(document.documentElement()); node >= 0; node = document.nextSiblingElement(node))
		if (namespaces.is(node, RELATIONSHIPS_NAMESPACE, "Relationship") && document.attribute(node, "Type") === SIGNATURE_ORIGIN)
			editor.remove(node)

	return editor.serialize()
}

function hasEncryptionData(document: XmlDocument, namespaces: Namespaces, fileEntry: number): boolean {
	for (let node = document.firstChildElement(fileEntry); node >= 0; node = document.nextSiblingElement(node))
		if (elementName(document, namespaces, node) === "manifest:encryption-data") return true

	return false
}

async function retypeOdf(bytes: Uint8Array, archive: ZipArchive, role: PackageRole): Promise<RetypedPackage | undefined> {
	const manifestEntry = archive.get(MANIFEST_PATH)

	if (manifestEntry === undefined) return undefined

	const mimetypeEntry = archive.get(MIMETYPE)
	const mimetype =
		mimetypeEntry === undefined || mimetypeEntry.uncompressedSize > MAX_MIMETYPE
			? undefined
			: decodeUtf8(await archive.read(mimetypeEntry), 0, mimetypeEntry.uncompressedSize).trim()
	const manifestBytes = await archive.read(manifestEntry)
	const document = parseXml(manifestBytes)
	const namespaces = new Namespaces(document)
	const root = document.documentElement()

	if (root < 0 || elementName(document, namespaces, root) !== "manifest:manifest") return undefined

	// The root entry (full-path "/") and the attribute that holds its media type, under the prefix the file uses.
	let rootEntry = -1
	let mediaTypeName: string | undefined
	let rootType: string | undefined
	// The whole package is one encrypted stream (ENCRYPTED_PACKAGE).
	let sealed = false
	const signatureEntries: number[] = []

	for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node)) {
		if (elementName(document, namespaces, node) !== "manifest:file-entry") continue

		const attributes = canonicalAttributes(document, namespaces, node)
		const fullPath = attributes.get("manifest:full-path")

		if (fullPath !== undefined && ODF_SIGNATURES.has(fullPath)) signatureEntries.push(node)
		if (fullPath === ENCRYPTED_PACKAGE) sealed ||= hasEncryptionData(document, namespaces, node)
		if (fullPath !== "/" || rootEntry >= 0) continue

		rootEntry = node
		rootType = attributes.get("manifest:media-type")

		for (const { name } of document.attributes(node)) {
			const colon = name.indexOf(":")

			if (colon > 0 && name.slice(colon + 1) === "media-type" && namespaces.uri(node, name.slice(0, colon)) === MANIFEST_NAMESPACE) {
				mediaTypeName = name
			}
		}
	}

	const found = lookup(ODF_TYPES, mimetype ?? rootType ?? "")

	if (found === undefined) return undefined

	const target = found.pair[role]

	if (found.role === role && (rootType === undefined || lookup(ODF_TYPES, rootType)?.role === role)) {
		return { bytes, extension: target.extension, unchanged: true }
	}

	// The document's own mimetype and manifest are inside the encrypted stream. LibreOffice opens no package whose
	// outer type differs from the inner one.
	if (sealed) return undefined

	const editor = new XmlEditor(document)

	if (rootEntry >= 0 && mediaTypeName !== undefined) editor.setAttribute(rootEntry, mediaTypeName, target.type)

	for (const node of signatureEntries) editor.remove(node)

	const manifest = editor.changed ? editor.serialize() : undefined
	const items: ZipPlanItem[] = []

	// The mimetype stream first, stored, without an extra field (Part 2 §3.3).
	if (mimetypeEntry !== undefined)
		items.push({ kind: "data", name: MIMETYPE, bytes: BytePieces.of([encodeUtf8(target.type)]), compress: false })

	for (const entry of archive.entries) {
		if (entry === mimetypeEntry || ODF_SIGNATURES.has(entry.name)) continue

		items.push(
			entry === manifestEntry && manifest !== undefined
				? { kind: "data", name: entry.name, bytes: BytePieces.of([manifest]), compress: true, template: entry }
				: { kind: "copy", entry }
		)
	}

	return { bytes: await zipped(items, archive), extension: target.extension, unchanged: false }
}

async function zipped(items: ZipPlanItem[], archive: ZipArchive): Promise<Uint8Array> {
	const sink = memorySink()

	await writeZip({ items }, archive, sink)

	return sink.bytes()
}
