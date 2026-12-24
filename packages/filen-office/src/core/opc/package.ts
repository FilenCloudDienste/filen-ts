import type { Slicing } from "../slicing"
import { encodeUtf8, parseXml, parseXmlSliced, type XmlDocument } from "../xml/index"
import { CONTENT_TYPES_PART, parseContentTypes, type ContentTypes } from "./contentTypes"
import { OpcError } from "./errors"
import type { ByteSource } from "./io"
import { joinBytes } from "./pieces"
import { isValidPartName, partKey, relationshipsPartName } from "./partNames"
import { Relationships, parseRelationships } from "./relationships"
import { METHOD_DEFLATE, METHOD_STORED, ZipArchive, type ZipEntry, type ZipOpenOptions } from "./zipReader"
import { planZip, type PartChange, type ZipChanges, type ZipPlan } from "./zipWriter"

const EMPTY = new Uint8Array(0)

// A part held elsewhere (in the archive a document was translated from), read when asked for.
export interface LinkedPart {
	readonly size: number
	read(): Promise<Uint8Array>
}

// An OPC package (docx, xlsx, pptx) over a lazily read zip. Parts are inflated on request and not kept:
// whoever parses a part owns the cache for it. Content types and relationships, small and read often,
// are parsed once (a read that failed is made again when next asked for).
//
// A package can also be a map of parts held in memory (a document translated from another format): it reads
// like an opened one and has no archive, so nothing saves from it.
export class OpcPackage {
	private readonly archive: ZipArchive | undefined
	private readonly memory: ReadonlyMap<string, Uint8Array | LinkedPart> | undefined
	private readonly parts = new Map<string, ZipEntry>()
	private contentTypesPromise: Promise<ContentTypes> | null = null
	private readonly relationshipsPromises = new Map<string, Promise<Relationships>>()

	private constructor(zip: ZipArchive | undefined, entries: readonly ZipEntry[], memory?: ReadonlyMap<string, Uint8Array | LinkedPart>) {
		this.archive = zip
		this.memory = memory

		for (const entry of entries) {
			// Folder entries some writers add are not parts.
			if (entry.name.endsWith("/") && entry.uncompressedSize === 0) continue

			if (!isValidPartName(entry.name)) throw new OpcError("invalidPartName", `Invalid part name ${entry.name}`)

			const key = partKey(entry.name)

			if (this.parts.has(key)) throw new OpcError("duplicatePart", `Part ${entry.name} appears twice`)

			this.parts.set(key, entry)
		}

		if (!this.parts.has(partKey(CONTENT_TYPES_PART))) {
			throw new OpcError("missingPart", "The package has no [Content_Types].xml")
		}
	}

	static async open(source: ByteSource, options: ZipOpenOptions = {}): Promise<OpcPackage> {
		const zip = await ZipArchive.open(source, options)

		return new OpcPackage(zip, zip.entries)
	}

	// Parts by name (as zip entry names: "word/document.xml"); reads return the arrays given, never copies, or
	// what a linked part reads.
	static fromParts(parts: ReadonlyMap<string, Uint8Array | LinkedPart>): OpcPackage {
		const entries: ZipEntry[] = []

		for (const [name, part] of parts) {
			const size = part instanceof Uint8Array ? part.length : part.size

			entries.push({
				index: entries.length,
				name,
				nameBytes: encodeUtf8(name),
				versionMadeBy: 20,
				versionNeeded: 20,
				flags: 0,
				method: 0,
				modTime: 0,
				modDate: 0,
				crc32: 0,
				compressedSize: size,
				uncompressedSize: size,
				localHeaderOffset: 0,
				internalAttributes: 0,
				externalAttributes: 0,
				extra: EMPTY,
				zip64Fields: 0,
				comment: EMPTY
			})
		}

		return new OpcPackage(undefined, entries, parts)
	}

	// The package was opened from an archive (false for one held in memory, whose zip throws).
	get hasArchive(): boolean {
		return this.archive !== undefined
	}

	// The archive the package was opened from (copies and save plans read it).
	get zip(): ZipArchive {
		if (this.archive === undefined) throw new OpcError("missingPart", "A package held in memory has no archive")

		return this.archive
	}

	// Every part's entry, in the archive's order (a package held in memory has entries too).
	entries(): IterableIterator<ZipEntry> {
		return this.parts.values()
	}

	// The zip entry of a part, matched as OPC compares names (case-insensitive, percent-decoded).
	entry(partName: string): ZipEntry | undefined {
		return this.parts.get(partKey(partName))
	}

	// The zip entry of a part whose bytes are in the package's archive as written there, stored or deflated (a raw copy
	// can take them into another zip any reader opens): undefined for a missing part, one held in memory, another
	// method, or a package without an archive.
	archived(partName: string): ZipEntry | undefined {
		if (this.archive === undefined) return undefined

		const entry = this.entry(partName)

		if (entry === undefined || this.memory?.has(entry.name) === true) return undefined

		return entry.method === METHOD_STORED || entry.method === METHOD_DEFLATE ? entry : undefined
	}

	has(partName: string): boolean {
		return this.parts.has(partKey(partName))
	}

	// With `slicing`, the host is given a turn whenever the slice is used up (inflating and parsing).
	async read(partName: string, slicing?: Slicing): Promise<Uint8Array> {
		const entry = this.entry(partName)

		if (entry === undefined) throw new OpcError("missingPart", `No part ${partName}`)

		const held = this.memory?.get(entry.name)

		if (held !== undefined) return held instanceof Uint8Array ? held : held.read()

		return slicing === undefined ? this.zip.read(entry) : this.zip.readSliced(entry, slicing)
	}

	async xml(partName: string, slicing?: Slicing): Promise<XmlDocument> {
		const bytes = await this.read(partName, slicing)

		return slicing === undefined ? parseXml(bytes) : parseXmlSliced(bytes, slicing)
	}

	contentTypes(): Promise<ContentTypes> {
		if (this.contentTypesPromise !== null) return this.contentTypesPromise

		const promise = this.read(CONTENT_TYPES_PART).then(parseContentTypes)

		this.contentTypesPromise = promise
		promise.catch(() => {
			if (this.contentTypesPromise === promise) this.contentTypesPromise = null
		})

		return promise
	}

	// Relationships whose source is `sourcePart` ("" for the package); none when it has no .rels part.
	relationships(sourcePart: string): Promise<Relationships> {
		const key = partKey(sourcePart)
		const held = this.relationshipsPromises.get(key)

		if (held !== undefined) return held

		const relsPart = relationshipsPartName(this.entry(sourcePart)?.name ?? sourcePart)
		const promise = this.has(relsPart)
			? this.read(relsPart).then(bytes => parseRelationships(bytes, sourcePart))
			: Promise.resolve(new Relationships([]))

		this.relationshipsPromises.set(key, promise)
		promise.catch(() => {
			if (this.relationshipsPromises.get(key) === promise) this.relationshipsPromises.delete(key)
		})

		return promise
	}

	// A save plan: untouched entries copied raw, replaced parts rewritten in place (names matched as OPC
	// does), new parts appended. New names must not collide with existing parts in any letter case, and
	// each must have a content type, from [Content_Types].xml as replaced in the same changes if it is.
	async plan(changes: ZipChanges): Promise<ZipPlan> {
		const toEntryName = (change: PartChange): PartChange => {
			const entry = this.entry(change.name)

			if (entry === undefined) throw new OpcError("missingPart", `No part ${change.name} to replace`)

			return { ...change, name: entry.name }
		}

		const added = new Set<string>()

		for (const change of changes.add ?? []) {
			const key = partKey(change.name)

			if (!isValidPartName(change.name)) throw new OpcError("invalidPartName", `Invalid part name ${change.name}`)
			if (this.parts.has(key) || added.has(key)) throw new OpcError("duplicatePart", `Part ${change.name} already exists`)

			added.add(key)
		}

		const contentTypesKey = partKey(CONTENT_TYPES_PART)
		const newTypes = [...(changes.replace ?? []), ...(changes.add ?? [])].find(change => partKey(change.name) === contentTypesKey)
		const types = newTypes !== undefined ? parseContentTypes(await joinBytes(newTypes.bytes)) : await this.contentTypes()

		for (const change of changes.add ?? []) {
			if (types.typeOf(change.name) === undefined) {
				throw new OpcError("missingContentType", `Part ${change.name} has no content type`)
			}
		}

		return planZip(this.zip, {
			replace: (changes.replace ?? []).map(toEntryName),
			remove: (changes.remove ?? []).map(name => this.entry(name)?.name ?? name),
			add: changes.add ?? []
		})
	}
}
