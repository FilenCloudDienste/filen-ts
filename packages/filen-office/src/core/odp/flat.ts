import { parseManifest, writeManifest, type ManifestEntryInit } from "../odf/manifest"
import { OdfNs } from "../odf/namespaces"
import { bytesSource, memorySink, type ByteSource } from "../opc/io"
import { BytePieces } from "../opc/pieces"
import { ZipArchive, type ZipLimits } from "../opc/zipReader"
import { writeZip, type ZipPlanItem } from "../opc/zipWriter"
import { PresentationError } from "../presentation/model"
import { NodeKind, type XmlDocument } from "../xml/document"
import { escapeAttribute } from "../xml/entities"
import { parseXml, parseXmlSliced } from "../xml/parse"
import { decodeUtf8, encodeUtf8 } from "../xml/utf8"
import type { Slicing } from "../slicing"

// Flat XML OpenDocument presentations (.fodp; ODF 1.3 Part 3 §2.1.2, office:document): one XML document holding what
// a package splits into content.xml, styles.xml, meta.xml and settings.xml, its pictures inline as office:binary-data
// (§10.4.5) and its embedded objects as nested office:document elements. The reader and writer work on packages, so a
// flat file is read as the package it describes and a saved package is written back as one flat document.

const PRESENTATION = "application/vnd.oasis.opendocument.presentation"
const PRESENTATION_TEMPLATE = "application/vnd.oasis.opendocument.presentation-template"
const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n'
const XLINK_ATTRIBUTES = ["href", "type", "show", "actuate"]
// Elements office:binary-data may stand in for a package stream in (ODF 1.3 Part 3 §10.4.5 parents).
const BINARY_PARENTS: ReadonlySet<string> = new Set(["image", "object-ole", "fill-image", "background-image", "list-level-style-image"])
// The elements of office:document in the order a package's parts hold them (§3.1.3).
const CONTENT_ORDER = ["scripts", "font-face-decls", "automatic-styles", "body"] as const
const MAX_DEPTH = 8

// Whether a file's first bytes are XML (after a byte order mark and whitespace) rather than a zip.
export function isFlatOdf(head: Uint8Array): boolean {
	let at = 0

	if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) at = 3
	else if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) return true

	while (at < head.length && (head[at] === 0x20 || head[at] === 0x09 || head[at] === 0x0a || head[at] === 0x0d)) at++

	return head[at] === 0x3c
}

// --- base64 (RFC 4648), straight between bytes ---

const ALPHABET = encodeUtf8("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
const VALUES = (() => {
	const values = new Int16Array(256).fill(-1)

	ALPHABET.forEach((byte, index) => {
		values[byte] = index
	})

	return values
})()

function decodeBase64(bytes: Uint8Array, start: number, end: number): Uint8Array {
	const out = new Uint8Array(Math.floor(((end - start) * 3) / 4) + 3)
	let value = 0
	let bits = 0
	let at = 0

	for (let index = start; index < end; index++) {
		const byte = bytes[index] ?? 0
		const digit = VALUES[byte] ?? -1

		if (digit < 0) {
			// Whitespace between lines and the padding are skipped; anything else is not base64.
			if (byte === 0x3d || byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue

			throw new PresentationError("malformed", "office:binary-data that is not base64")
		}

		value = ((value << 6) | digit) & 0xffffff
		bits += 6

		if (bits >= 8) {
			bits -= 8
			out[at++] = (value >> bits) & 0xff
		}
	}

	return out.slice(0, at)
}

function encodeBase64(bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(Math.ceil(bytes.length / 3) * 4)
	let at = 0

	for (let index = 0; index < bytes.length; index += 3) {
		const a = bytes[index] ?? 0
		const b = bytes[index + 1] ?? 0
		const c = bytes[index + 2] ?? 0

		out[at++] = ALPHABET[a >> 2] ?? 0
		out[at++] = ALPHABET[((a & 3) << 4) | (b >> 4)] ?? 0
		out[at++] = index + 1 < bytes.length ? (ALPHABET[((b & 15) << 2) | (c >> 6)] ?? 0) : 0x3d
		out[at++] = index + 2 < bytes.length ? (ALPHABET[c & 63] ?? 0) : 0x3d
	}

	return out
}

// --- shared ---

class Chunks {
	readonly parts: Uint8Array[] = []
	size = 0

	push(bytes: Uint8Array): void {
		if (bytes.length === 0) return

		this.parts.push(bytes)
		this.size += bytes.length
	}

	text(text: string): void {
		this.push(encodeUtf8(text))
	}

	join(): Uint8Array {
		const out = new Uint8Array(this.size)
		let at = 0

		for (const part of this.parts) {
			out.set(part, at)
			at += part.length
		}

		return out
	}
}

function prefixOf(name: string): string {
	const colon = name.indexOf(":")

	return colon < 0 ? "" : name.slice(0, colon)
}

// The prefix `namespace` is declared under on `element`, or undefined.
function declaredPrefix(document: XmlDocument, element: number, namespace: string): string | undefined {
	for (const attribute of document.attributes(element)) {
		if (attribute.value !== namespace) continue
		if (attribute.name === "xmlns") return ""
		if (attribute.name.startsWith("xmlns:")) return attribute.name.slice(6)
	}

	return undefined
}

function qualified(prefix: string, local: string): string {
	return prefix === "" ? local : `${prefix}:${local}`
}

function childElements(document: XmlDocument, element: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

// The style names an attribute refers to: any …style-name and style:page-layout-name names one, a …class-names
// attribute a list of them.
function referencedNames(name: string, value: string): readonly string[] {
	const local = name.slice(name.indexOf(":") + 1)

	if (local.endsWith("style-name") || local === "page-layout-name") return [value]
	if (local.endsWith("class-names")) return value.split(/\s+/u).filter(each => each !== "")

	return []
}

// Every style name the elements inside `element` (itself included) refer to.
function referencesIn(document: XmlDocument, element: number, into: Set<string>): void {
	const end = document.end(element)

	for (let node = element; node < document.count && document.start(node) < end; node++) {
		if (document.kind(node) !== NodeKind.Element) continue

		for (const attribute of document.attributes(node))
			for (const name of referencedNames(attribute.name, attribute.value)) into.add(name)
	}
}

function styleNameOf(document: XmlDocument, element: number): string | undefined {
	for (const attribute of document.attributes(element))
		if (attribute.name.endsWith(":name") && prefixOf(attribute.name) !== "") return attribute.value

	return undefined
}

// The styles-side automatic styles renamed apart from content.xml's: name, then family, to the new name.
interface Renaming {
	readonly names: ReadonlyMap<string, ReadonlyMap<string, string>>
	// The namespaces styles.xml's root declares, by prefix.
	readonly uris: ReadonlyMap<string, string>
	// Names more than one styles-side style carries.
	readonly shared: ReadonlySet<string>
}

const DATA_STYLES = new Set([
	"number-style",
	"currency-style",
	"percentage-style",
	"date-style",
	"time-style",
	"boolean-style",
	"text-style"
])
const DRAWING_PAGES = new Set(["page", "master-page", "notes", "handout-master"])
const TABLE_FAMILIES = new Map([
	["table", "table"],
	["table-column", "table-column"],
	["table-row", "table-row"],
	["table-cell", "table-cell"],
	["covered-table-cell", "table-cell"]
])

function attributeLocal(name: string): string {
	return name.slice(name.indexOf(":") + 1)
}

// The family a style element defines, by which a reference finds it (§16.2).
function styleFamily(document: XmlDocument, element: number): string {
	const local = document.localName(element)

	if (local === "style") {
		for (const attribute of document.attributes(element)) if (attributeLocal(attribute.name) === "family") return attribute.value

		return ""
	}

	if (local === "list-style") return "list"
	if (DATA_STYLES.has(local)) return "data"

	return local
}

// The families a style reference on `element` can name, or undefined where the attribute does not tell.
function referenceFamilies(
	document: XmlDocument,
	element: number,
	name: string,
	uris: ReadonlyMap<string, string>
): readonly string[] | undefined {
	const local = attributeLocal(name)
	const on = document.localName(element)

	switch (local) {
		case "parent-style-name":
		case "next-style-name":
			return on === "style" ? [styleFamily(document, element)] : undefined
		case "list-style-name":
			return ["list"]
		case "data-style-name":
		case "percentage-data-style-name":
			return ["data"]
		case "page-layout-name":
			return ["page-layout"]
		case "default-cell-style-name":
			return ["table-cell"]
		case "text-style-name":
			return ["paragraph", "text"]
		case "style-name":
		case "class-names":
		case "cond-style-name":
			break
		default:
			return undefined
	}

	switch (uris.get(prefixOf(name))) {
		case OdfNs.presentation:
			return ["presentation"]
		case OdfNs.draw:
			return local === "style-name" && DRAWING_PAGES.has(on) ? ["drawing-page"] : ["graphic"]
		case OdfNs.chart:
			return ["chart"]
		case OdfNs.table: {
			const family = TABLE_FAMILIES.get(on)

			return family === undefined ? undefined : [family]
		}
		case OdfNs.text:
			if (local !== "style-name" || on === "p" || on === "h") return ["paragraph"]
			if (on === "list" || on === "numbered-paragraph") return ["list"]

			return on === "span" || on === "a" || on.startsWith("list-level-style") || on === "outline-level-style" ? ["text"] : undefined
		default:
			return undefined
	}
}

// What a style reference to `name` becomes, or undefined when it names no renamed style.
function renamedName(renaming: Renaming, name: string, families: readonly string[] | undefined): string | undefined {
	const byFamily = renaming.names.get(name)

	if (byFamily === undefined) return undefined

	if (families === undefined) {
		if (byFamily.size !== 1 || renaming.shared.has(name)) return undefined

		for (const renamed of byFamily.values()) return renamed

		return undefined
	}

	for (const family of families) {
		const renamed = byFamily.get(family)

		if (renamed !== undefined) return renamed
	}

	return undefined
}

// An attribute's value with the renamed styles it refers to renamed, or undefined when nothing in it changes.
function renamedValue(
	renaming: Renaming | undefined,
	document: XmlDocument,
	element: number,
	name: string,
	value: string
): string | undefined {
	if (renaming === undefined || renaming.names.size === 0) return undefined

	const names = referencedNames(name, value)

	if (names.length === 0 || !names.some(each => renaming.names.has(each))) return undefined

	const families = referenceFamilies(document, element, name, renaming.uris)

	if (!attributeLocal(name).endsWith("class-names")) return renamedName(renaming, value, families)

	let changed = false
	const out = value
		.split(/(\s+)/u)
		.map(each => {
			const renamed = renamedName(renaming, each, families)

			if (renamed === undefined) return each

			changed = true

			return renamed
		})
		.join("")

	return changed ? out : undefined
}

// A start tag written from its attributes, `drop` left out and `renaming` applied to style references.
function startTag(
	document: XmlDocument,
	element: number,
	drop: (name: string) => boolean,
	renaming: Renaming | undefined,
	selfClosing: boolean,
	ownName?: string
): string {
	let out = `<${document.name(element)}`

	for (const attribute of document.attributes(element)) {
		if (drop(attribute.name)) continue

		const value =
			ownName !== undefined && attribute.name.endsWith(":name") && prefixOf(attribute.name) !== ""
				? ownName
				: (renamedValue(renaming, document, element, attribute.name, attribute.value) ?? attribute.value)

		out += ` ${attribute.name}="${escapeAttribute(value)}"`
	}

	return `${out}${selfClosing ? "/>" : ">"}`
}

// --- flat document to package ---

interface PackageEntry {
	readonly name: string
	readonly bytes: Uint8Array
	readonly mediaType: string
	readonly compress: boolean
}

const PICTURE_TYPES: readonly {
	readonly extension: string
	readonly mediaType: string
	readonly compress: boolean
	test(bytes: Uint8Array): boolean
}[] = [
	{
		extension: "png",
		mediaType: "image/png",
		compress: false,
		test: b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
	},
	{ extension: "jpg", mediaType: "image/jpeg", compress: false, test: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
	{
		extension: "gif",
		mediaType: "image/gif",
		compress: false,
		test: b => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38
	},
	{
		extension: "webp",
		mediaType: "image/webp",
		compress: false,
		test: b =>
			b[0] === 0x52 &&
			b[1] === 0x49 &&
			b[2] === 0x46 &&
			b[3] === 0x46 &&
			b[8] === 0x57 &&
			b[9] === 0x45 &&
			b[10] === 0x42 &&
			b[11] === 0x50
	},
	{ extension: "bmp", mediaType: "image/bmp", compress: true, test: b => b[0] === 0x42 && b[1] === 0x4d },
	{
		extension: "tif",
		mediaType: "image/tiff",
		compress: true,
		test: b =>
			(b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) ||
			(b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a)
	},
	{
		extension: "wmf",
		mediaType: "image/x-wmf",
		compress: true,
		test: b =>
			(b[0] === 0xd7 && b[1] === 0xcd && b[2] === 0xc6 && b[3] === 0x9a) || (b[0] === 1 && b[1] === 0 && b[2] === 9 && b[3] === 0)
	},
	{
		extension: "emf",
		mediaType: "image/x-emf",
		compress: true,
		test: b =>
			b[0] === 1 && b[1] === 0 && b[2] === 0 && b[3] === 0 && b[40] === 0x20 && b[41] === 0x45 && b[42] === 0x4d && b[43] === 0x46
	},
	{
		extension: "pdf",
		mediaType: "application/pdf",
		compress: false,
		test: b => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46
	},
	{ extension: "svg", mediaType: "image/svg+xml", compress: true, test: isFlatOdf }
]

class Unflattening {
	readonly entries: PackageEntry[] = []
	readonly manifest: ManifestEntryInit[] = []
	private pictures = 0
	private objects = 0

	readonly document: XmlDocument

	constructor(document: XmlDocument) {
		this.document = document
	}

	// office:document `root` as the package parts under `directory` ("" or "Object N/"); `inherited`: the namespace
	// declarations in scope (a nested document's own come on top).
	split(root: number, directory: string, inherited: readonly { name: string; value: string }[], depth: number): void {
		const document = this.document
		const office = document.prefix(root)
		const attributes = new Map<string, string>()

		for (const attribute of inherited) attributes.set(attribute.name, attribute.value)
		for (const attribute of document.attributes(root)) attributes.set(attribute.name, attribute.value)

		const mimetype = attributes.get(qualified(office, "mimetype"))

		attributes.delete(qualified(office, "mimetype"))

		let xlink = [...attributes].find(([name, value]) => value === OdfNs.xlink && name.startsWith("xmlns:"))?.[0].slice(6)

		if (xlink === undefined) {
			xlink = "xlink"
			attributes.set("xmlns:xlink", OdfNs.xlink)
		}

		const namespaces = [...attributes]
			.filter(([name]) => name === "xmlns" || name.startsWith("xmlns:"))
			.map(([name, value]) => ({ name, value }))
		const rootAttributes = [...attributes].map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join("")
		const children = new Map<string, number>()

		for (const child of childElements(document, root))
			if (document.prefix(child) === office) children.set(document.localName(child), child)

		const context = { office, xlink, directory, namespaces, depth }
		const automatic = children.get("automatic-styles")
		const styles = children.get("styles")
		const masters = children.get("master-styles")
		// What the master pages and common styles name goes with styles.xml (§3.1.3.3), the rest with content.xml.
		const stylesSide = new Set<string>()

		if (styles !== undefined) referencesIn(document, styles, stylesSide)
		if (masters !== undefined) referencesIn(document, masters, stylesSide)

		const contentAutomatic: number[] = []
		const stylesAutomatic: number[] = []

		if (automatic !== undefined) {
			const all = childElements(document, automatic)
			const named = new Map<string, number[]>()

			for (const style of all) {
				const name = styleNameOf(document, style)

				if (name !== undefined) named.set(name, [...(named.get(name) ?? []), style])
			}

			// Styles a style on one side names (a parent, a list style, a data style) go to that side too.
			const close = (side: Set<string>): void => {
				const pending = [...side]

				for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
					for (const style of named.get(name) ?? []) {
						const more = new Set<string>()

						referencesIn(document, style, more)

						for (const each of more) {
							if (side.has(each)) continue

							side.add(each)
							pending.push(each)
						}
					}
				}
			}
			const contentSide = new Set<string>()

			for (const key of CONTENT_ORDER) {
				const element = children.get(key)

				if (element !== undefined && key !== "automatic-styles") referencesIn(document, element, contentSide)
			}

			close(stylesSide)
			close(contentSide)

			for (const style of all) {
				const name = styleNameOf(document, style)
				const onStyles = name !== undefined && stylesSide.has(name)

				if (onStyles) stylesAutomatic.push(style)
				if (!onStyles || contentSide.has(name)) contentAutomatic.push(style)
			}
		}

		const part = (rootName: string, body: (out: Chunks) => void): Uint8Array => {
			const out = new Chunks()

			out.text(`${DECLARATION}<${qualified(office, rootName)}${rootAttributes}>`)
			body(out)
			out.text(`</${qualified(office, rootName)}>`)

			return out.join()
		}
		const copy = (out: Chunks, key: string): void => {
			const element = children.get(key)

			if (element !== undefined) this.copy(out, element, context)
		}
		const automaticStyles = (out: Chunks, styles: readonly number[]): void => {
			out.text(`<${qualified(office, "automatic-styles")}>`)

			for (const style of styles) this.copy(out, style, context)

			out.text(`</${qualified(office, "automatic-styles")}>`)
		}

		this.add(
			`${directory}content.xml`,
			part("document-content", out => {
				copy(out, "scripts")
				copy(out, "font-face-decls")
				automaticStyles(out, contentAutomatic)
				copy(out, "body")
			}),
			"text/xml"
		)
		this.add(
			`${directory}styles.xml`,
			part("document-styles", out => {
				copy(out, "font-face-decls")
				copy(out, "styles")
				automaticStyles(out, stylesAutomatic)
				copy(out, "master-styles")
			}),
			"text/xml"
		)

		if (children.has("meta"))
			this.add(
				`${directory}meta.xml`,
				part("document-meta", out => copy(out, "meta")),
				"text/xml"
			)
		if (children.has("settings"))
			this.add(
				`${directory}settings.xml`,
				part("document-settings", out => copy(out, "settings")),
				"text/xml"
			)

		const version = attributes.get(qualified(office, "version"))

		this.manifest.unshift({
			fullPath: directory === "" ? "/" : directory,
			mediaType: mimetype ?? "",
			...(version === undefined ? {} : { version })
		})
	}

	private add(name: string, bytes: Uint8Array, mediaType: string, compress = true): void {
		this.entries.push({ name, bytes, mediaType, compress })
		this.manifest.push({ fullPath: name, mediaType })
	}

	// `element` copied as it is, but for a stream inline as office:binary-data (stored as a package stream the element
	// links) and an embedded object's nested office:document (split into its own directory).
	private copy(
		out: Chunks,
		element: number,
		context: {
			readonly office: string
			readonly xlink: string
			readonly directory: string
			readonly namespaces: readonly { name: string; value: string }[]
			readonly depth: number
		}
	): void {
		const document = this.document
		const bytes = document.bytes
		const end = document.end(element)
		let at = document.start(element)
		let skip = -1

		for (let node = element + 1; node < document.count && document.start(node) < end; node++) {
			if (document.kind(node) !== NodeKind.Element || document.start(node) < skip) continue

			const first = document.firstChildElement(node)

			if (first < 0 || document.prefix(first) !== context.office) continue

			const inner = document.localName(first)
			let href: string

			if (inner === "binary-data" && BINARY_PARENTS.has(document.localName(node))) {
				href = this.stream(
					decodeBase64(bytes, document.contentStart(first), document.contentEnd(first)),
					document.localName(node) === "object-ole",
					context.directory
				)
			} else if (inner === "document" && document.localName(node) === "object") {
				if (context.depth >= MAX_DEPTH) throw new PresentationError("tooDeep", "Embedded objects nested too deep")

				const directory = `${context.directory}Object ${String(++this.objects)}/`

				this.split(first, directory, context.namespaces, context.depth + 1)
				href = `./${directory.slice(context.directory.length, -1)}`
			} else continue

			const links = XLINK_ATTRIBUTES.map(local => qualified(context.xlink, local))
			const tag = startTag(document, node, name => links.includes(name), undefined, false).slice(0, -1)
			out.push(bytes.subarray(at, document.start(node)))
			out.text(
				`${tag} ${links[0] ?? ""}="${escapeAttribute(href)}" ${links[1] ?? ""}="simple" ${links[2] ?? ""}="embed" ${links[3] ?? ""}="onLoad">`
			)
			out.push(bytes.subarray(document.openEnd(node), document.start(first)))
			at = document.end(first)
			skip = at
		}

		out.push(bytes.subarray(at, end))
	}

	private stream(data: Uint8Array, ole: boolean, directory: string): string {
		// An OLE stream is named as embedded objects are, from the same count (never an object directory's name).
		if (ole) {
			const index = String(++this.objects)

			this.add(`${directory}Object ${index}`, data, "application/vnd.sun.star.oleobject")

			return `./Object ${index}`
		}

		const index = String(++this.pictures)

		const type = PICTURE_TYPES.find(each => each.test(data))
		const name = `Pictures/image${index}.${type?.extension ?? "bin"}`

		this.add(`${directory}${name}`, data, type?.mediaType ?? "application/octet-stream", type?.compress ?? true)

		return name
	}
}

// The package a flat ODF presentation describes, zipped in memory as a .odp is (mimetype first and stored, the
// manifest last). Throws PresentationError (malformed, unsupported) for a document that is no flat presentation.
export async function unflattenOdp(bytes: Uint8Array, slicing?: Slicing): Promise<Uint8Array> {
	let document: XmlDocument

	try {
		document = slicing === undefined ? parseXml(bytes) : await parseXmlSliced(bytes, slicing)
	} catch (error) {
		throw new PresentationError("malformed", error instanceof Error ? error.message : "Not XML")
	}

	const root = document.documentElement()

	if (root < 0 || document.localName(root) !== "document" || declaredPrefix(document, root, OdfNs.office) !== document.prefix(root))
		throw new PresentationError("malformed", "No office:document")

	const mimetype = document.attribute(root, qualified(document.prefix(root), "mimetype"))

	if (mimetype !== PRESENTATION && mimetype !== PRESENTATION_TEMPLATE)
		throw new PresentationError("unsupported", `A flat document of type ${mimetype ?? "none"}`)

	const flat = new Unflattening(document)

	flat.split(root, "", [], 0)

	const items: ZipPlanItem[] = [
		{ kind: "data", name: "mimetype", bytes: BytePieces.of([encodeUtf8(mimetype)]), compress: false },
		...flat.entries.map((entry): ZipPlanItem => ({
			kind: "data",
			name: entry.name,
			bytes: BytePieces.of([entry.bytes]),
			compress: entry.compress
		})),
		{ kind: "data", name: "META-INF/manifest.xml", bytes: BytePieces.of([writeManifest("1.3", flat.manifest)]), compress: true }
	]
	const sink = memorySink()

	await writeZip({ items }, null, sink)

	return sink.bytes()
}

// --- package to flat document ---

interface Flattening {
	readonly archive: ZipArchive
	readonly types: ReadonlyMap<string, string>
}

async function xmlOf(flattening: Flattening, name: string): Promise<XmlDocument | undefined> {
	const entry = flattening.archive.get(name)

	return entry === undefined ? undefined : parseXml(await flattening.archive.read(entry))
}

// The package entry an xlink:href inside `directory` names, when it is one of this package's.
function packagePath(
	flattening: Flattening,
	directory: string,
	href: string
): { readonly name: string; readonly object: boolean } | undefined {
	if (href === "" || /^[a-z][a-z0-9+.-]*:/iu.test(href) || href.startsWith("/") || href.startsWith("#") || href.startsWith("../"))
		return undefined

	const relative = href.replace(/^(\.\/)+/u, "").replace(/\/+$/u, "")
	let decoded = relative

	try {
		decoded = decodeURIComponent(relative)
	} catch {
		// Not percent-encoded as an IRI: the name as written.
	}

	for (const name of decoded === relative ? [relative] : [relative, decoded]) {
		const path = `${directory}${name}`

		if (flattening.archive.get(`${path}/content.xml`) !== undefined) return { name: `${path}/`, object: true }
		if (flattening.archive.get(path) !== undefined) return { name: path, object: false }
	}

	return undefined
}

// The content of `element` with what it links from the package inline (a stream as office:binary-data, an object as
// its office:document) and, on the styles side, the automatic styles renamed apart from content.xml's.
async function inlineInto(
	out: Chunks,
	flattening: Flattening,
	document: XmlDocument,
	element: number,
	context: { readonly office: string; readonly xlink: string | undefined; readonly directory: string; readonly depth: number },
	renaming: Renaming | undefined,
	ownName?: string
): Promise<void> {
	const bytes = document.bytes
	const end = document.end(element)
	const links = context.xlink === undefined ? [] : XLINK_ATTRIBUTES.map(local => qualified(context.xlink ?? "", local))
	const hrefName = links[0]
	let at = document.start(element)

	for (let node = element; node < document.count && document.start(node) < end; node++) {
		if (document.kind(node) !== NodeKind.Element) continue

		const href = hrefName === undefined ? undefined : document.attribute(node, hrefName)
		const target = href === undefined ? undefined : packagePath(flattening, context.directory, href)
		const local = document.localName(node)
		const own = node === element ? ownName : undefined
		const renames =
			own !== undefined ||
			document.attributes(node).some(each => renamedValue(renaming, document, node, each.name, each.value) !== undefined)

		if (target === undefined && !renames) continue

		const selfClosing = document.isSelfClosing(node)

		out.push(bytes.subarray(at, document.start(node)))

		if (target === undefined) {
			out.text(startTag(document, node, () => false, renaming, selfClosing, own))
			at = document.openEnd(node)

			continue
		}

		if (target.object ? local !== "object" : !BINARY_PARENTS.has(local))
			throw new PresentationError("unsupported", `A flat document cannot hold ${target.name} (${document.name(node)})`)

		out.text(startTag(document, node, name => links.includes(name), renaming, false, own))

		if (target.object) {
			if (context.depth >= MAX_DEPTH) throw new PresentationError("tooDeep", "Embedded objects nested too deep")

			await flattenDocument(out, flattening, target.name, context.depth + 1)
		} else {
			const entry = flattening.archive.get(target.name)

			if (entry === undefined) throw new PresentationError("notFound", target.name)

			out.text(`<${qualified(context.office, "binary-data")}>`)
			out.push(encodeBase64(await flattening.archive.read(entry)))
			out.text(`</${qualified(context.office, "binary-data")}>`)
		}

		if (selfClosing) {
			out.text(`</${document.name(node)}>`)
			at = document.end(node)
		} else at = document.openEnd(node)
	}

	out.push(bytes.subarray(at, end))
}

// The package's document under `directory` as one office:document element.
async function flattenDocument(out: Chunks, flattening: Flattening, directory: string, depth: number): Promise<void> {
	const content = await xmlOf(flattening, `${directory}content.xml`)

	if (content === undefined) throw new PresentationError("malformed", `${directory}content.xml is missing`)

	const styles = await xmlOf(flattening, `${directory}styles.xml`)
	const meta = await xmlOf(flattening, `${directory}meta.xml`)
	const settings = await xmlOf(flattening, `${directory}settings.xml`)
	const parts = [content, styles, meta, settings].filter(part => part !== undefined)
	const contentRoot = content.documentElement()
	const office = content.prefix(contentRoot)
	const attributes = new Map<string, string>()

	for (const part of parts) {
		for (const attribute of part.attributes(part.documentElement()))
			if (!attributes.has(attribute.name)) attributes.set(attribute.name, attribute.value)
	}

	const mimetype = flattening.types.get(directory === "" ? "/" : directory)

	attributes.set(qualified(office, "mimetype"), mimetype ?? PRESENTATION)

	const children = (part: XmlDocument | undefined): Map<string, number> => {
		const out = new Map<string, number>()

		if (part === undefined) return out

		const root = part.documentElement()

		for (const child of childElements(part, root)) if (part.prefix(child) === part.prefix(root)) out.set(part.localName(child), child)

		return out
	}
	const fromContent = children(content)
	const fromStyles = children(styles)
	const contentContext = { office, xlink: declaredPrefix(content, contentRoot, OdfNs.xlink), directory, depth }
	const stylesContext = {
		...contentContext,
		xlink: styles === undefined ? undefined : declaredPrefix(styles, styles.documentElement(), OdfNs.xlink)
	}
	const element = (part: XmlDocument | undefined, of: Map<string, number>, key: string): number | undefined =>
		part === undefined ? undefined : of.get(key)

	// One office:automatic-styles: content.xml's, then styles.xml's not already there; a styles.xml style whose name and
	// family content.xml gives another style is renamed, with what the styles side names it by.
	const contentStyles = new Map<string, Uint8Array>()
	const contentAutomatic = element(content, fromContent, "automatic-styles")
	const stylesAutomatic = element(styles, fromStyles, "automatic-styles")
	const familyKey = (family: string, name: string): string => `${family}\u0000${name}`

	if (contentAutomatic !== undefined) {
		for (const style of childElements(content, contentAutomatic)) {
			const name = styleNameOf(content, style)

			if (name !== undefined) contentStyles.set(familyKey(styleFamily(content, style), name), content.raw(style))
		}
	}

	const names = new Map<string, Map<string, string>>()
	const shared = new Set<string>()
	const uris = new Map<string, string>()
	const keptStyles: number[] = []

	if (styles !== undefined && stylesAutomatic !== undefined) {
		const stylesRoot = styles.documentElement()
		const taken = new Set<string>()
		const common = element(styles, fromStyles, "styles")

		for (const attribute of styles.attributes(stylesRoot)) {
			if (attribute.name === "xmlns") uris.set("", attribute.value)
			else if (attribute.name.startsWith("xmlns:")) uris.set(attribute.name.slice(6), attribute.value)
		}

		for (const style of [...(common === undefined ? [] : childElements(styles, common)), ...childElements(styles, stylesAutomatic)]) {
			const name = styleNameOf(styles, style)

			if (name === undefined) continue
			if (taken.has(name)) shared.add(name)

			taken.add(name)
		}

		for (const key of contentStyles.keys()) taken.add(key.slice(key.indexOf("\u0000") + 1))

		// Whether `name` of `family` was newly renamed.
		const rename = (name: string, family: string): boolean => {
			const byFamily = names.get(name) ?? new Map<string, string>()

			if (byFamily.has(family)) return false

			let index = 1

			while (taken.has(`${name}_${String(index)}`)) index++

			byFamily.set(family, `${name}_${String(index)}`)
			taken.add(`${name}_${String(index)}`)
			names.set(name, byFamily)

			return true
		}
		// Byte-identical to content.xml's style of the same family and name, so dropped unless what it names is renamed.
		const identical = new Set<number>()

		for (const style of childElements(styles, stylesAutomatic)) {
			const name = styleNameOf(styles, style)

			if (name === undefined) continue

			const family = styleFamily(styles, style)
			const same = contentStyles.get(familyKey(family, name))

			if (same === undefined) continue

			if (sameBytes(same, styles.raw(style))) identical.add(style)
			else rename(name, family)
		}

		// Same bytes resolve to other styles once a style they name is renamed: such a style is renamed too, which can
		// in turn reach another. Each identical style is checked only when a name it refers to is newly renamed.
		if (names.size > 0 && identical.size > 0) {
			const resolving: Renaming = { names, uris, shared }
			const referencing = new Map<string, number[]>()
			const referenced = new Set<string>()

			for (const style of identical) {
				referenced.clear()
				referencesIn(styles, style, referenced)

				for (const name of referenced) {
					const list = referencing.get(name)

					if (list === undefined) referencing.set(name, [style])
					else list.push(style)
				}
			}

			const pending = [...names.keys()]

			for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
				for (const style of referencing.get(name) ?? []) {
					if (!identical.has(style) || !referencesRenamed(resolving, styles, style)) continue

					identical.delete(style)

					const own = styleNameOf(styles, style) ?? ""

					if (rename(own, styleFamily(styles, style))) pending.push(own)
				}
			}
		}

		for (const style of childElements(styles, stylesAutomatic)) if (!identical.has(style)) keptStyles.push(style)
	}

	const renaming: Renaming = { names, uris, shared }

	const root = qualified(office, "document")

	out.text(`<${root}${[...attributes].map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join("")}>`)

	const plain = async (part: XmlDocument | undefined, key: string, context: typeof contentContext, renames?: Renaming) => {
		const node = part === undefined ? undefined : children(part).get(key)

		if (part !== undefined && node !== undefined) await inlineInto(out, flattening, part, node, context, renames)
	}

	await plain(meta, "meta", contentContext)
	await plain(settings, "settings", contentContext)
	await plain(content, "scripts", contentContext)

	// Font declarations: content.xml's, then styles.xml's of other names.
	const contentFonts = element(content, fromContent, "font-face-decls")
	const stylesFonts = element(styles, fromStyles, "font-face-decls")

	if (contentFonts !== undefined || stylesFonts !== undefined) {
		const declared = new Set<string>()

		out.text(`<${qualified(office, "font-face-decls")}>`)

		if (contentFonts !== undefined) {
			for (const font of childElements(content, contentFonts)) {
				declared.add(styleNameOf(content, font) ?? "")
				out.push(content.raw(font))
			}
		}

		if (styles !== undefined && stylesFonts !== undefined) {
			for (const font of childElements(styles, stylesFonts))
				if (!declared.has(styleNameOf(styles, font) ?? "")) out.push(styles.raw(font))
		}

		out.text(`</${qualified(office, "font-face-decls")}>`)
	}

	await plain(styles, "styles", stylesContext, renaming)

	out.text(`<${qualified(office, "automatic-styles")}>`)

	if (contentAutomatic !== undefined)
		for (const style of childElements(content, contentAutomatic))
			await inlineInto(out, flattening, content, style, contentContext, undefined)

	if (styles !== undefined) {
		for (const style of keptStyles) {
			const name = styleNameOf(styles, style)

			// A renamed style's own name changes with what names it.
			await inlineInto(
				out,
				flattening,
				styles,
				style,
				stylesContext,
				renaming,
				name === undefined ? undefined : names.get(name)?.get(styleFamily(styles, style))
			)
		}
	}

	out.text(`</${qualified(office, "automatic-styles")}>`)

	await plain(styles, "master-styles", stylesContext, renaming)
	await plain(content, "body", contentContext)

	out.text(`</${root}>`)
}

// Whether a style reference inside `element` (itself included) names a renamed style.
function referencesRenamed(renaming: Renaming, document: XmlDocument, element: number): boolean {
	const end = document.end(element)

	for (let node = element; node < document.count && document.start(node) < end; node++) {
		if (document.kind(node) !== NodeKind.Element) continue

		for (const attribute of document.attributes(node))
			if (renamedValue(renaming, document, node, attribute.name, attribute.value) !== undefined) return true
	}

	return false
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false

	for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false

	return true
}

// A saved package (a .odp zip) as one flat XML document (.fodp). Throws PresentationError (unsupported) for what
// a flat document cannot hold: a package stream an element links that office:binary-data cannot stand in for (a
// sound or video), or an encrypted package.
export async function flattenOdp(zip: Uint8Array | ByteSource, limits?: Partial<ZipLimits>): Promise<Uint8Array> {
	const archive = await ZipArchive.open(zip instanceof Uint8Array ? bytesSource(zip) : zip, limits === undefined ? {} : { limits })
	const manifestEntry = archive.get("META-INF/manifest.xml")
	const types = new Map<string, string>()

	if (manifestEntry !== undefined) {
		const manifest = parseManifest(await archive.read(manifestEntry))

		for (const entry of manifest.entries) {
			if (entry.encryption !== undefined) throw new PresentationError("unsupported", "A flat document cannot be encrypted")

			types.set(entry.fullPath, entry.mediaType)
		}
	}

	const mimetype = archive.get("mimetype")

	if (mimetype !== undefined) types.set("/", decodeUtf8(await archive.read(mimetype)).trim())

	const out = new Chunks()

	out.text(DECLARATION)
	await flattenDocument(out, { archive, types }, "", 0)

	return out.join()
}
