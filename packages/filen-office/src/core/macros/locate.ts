import { Unzlib } from "fflate"
import { CfbError, CfbFile, isCompoundFile, type CfbEntry } from "../cfb"
import { upperName } from "../cfb/reader"
import { OpcError, OpcPackage, ZipArchive, ZipError, bytesSource, type ByteSource, type ZipEntry } from "../opc"
import { OdfNs } from "../odf/namespaces"
import { FLAT_MAX_BYTES, isFlatOdf } from "../odp/flat"
import { endsInSyncFlush } from "../ppt/records"
import { Namespaces, XmlError, parseXml } from "../xml"
import { FLAT_BASIC_MARKERS, flatBasicParts } from "./basic/flat"
import { MACRO_PROJECT_LIMITS, MACRO_SIGNATURE_LIMITS } from "./limits"
import type { MacroContainer, MacroSignatureBlob, MacroSignatureFormat, MacroSource } from "./types"

// Locating a document's macro project: the OOXML vbaProject part, the .doc Macros and
// .xls _VBA_PROJECT_CUR storages, the compound file a .ppt keeps in an ExOleObjStg, and the Basic/, Dialogs/ and
// Scripts/ entries of an ODF package, and the Basic libraries a flat XML OpenDocument file embeds in office:scripts. Only
// containers are read here, through the core/cfb and core/opc APIs; the
// project itself is parsed by ovba/* and basic/*.
//
// Every byte is attacker data. Each project is capped at MACRO_PROJECT_LIMITS.projectBytes before anything is
// allocated for it (declared sizes are checked first, the .ppt inflate stops at its output cap), and every stream of a
// located project has been read once here, so MacroSource.read never fails on bad bytes later. A project that is
// present but cannot be read is "unreadable", never "none": a damaged container must not hide that a file has
// macros.

export type MacroLocation =
	| { readonly kind: "none" }
	| { readonly kind: "located"; readonly source: MacroSource }
	// Macros are (or may be) present but cannot be read; container is undefined when not even that is known.
	| { readonly kind: "unreadable"; readonly container: MacroContainer | undefined; readonly reason: string }

const NONE: MacroLocation = Object.freeze({ kind: "none" })

// Records of a .ppt the walk to the VBAInfoAtom may read (headers and atoms together), and edits it may follow.
const PPT_RECORD_BUDGET = 200_000
const PPT_USER_EDITS = 4096
// Persist directories larger than this together are refused (2^20 persist ids of 4 bytes each, plus their entry
// words): it bounds both the bytes held and the bytes one id lookup scans, however many edits there are and however
// their directories overlap.
const PPT_DIRECTORY_BYTES = 8 * 1024 * 1024
// Compressed bytes per inflate step: one step yields at most about 1032 times as much (4 MiB).
const INFLATE_STEP = 4 * 1024

// Relationship types ([MS-OFFMACRO2] §2.2.2-§2.2.4, [MS-OFFMACRO] §2.1).
const VBA_PROJECT_RELATIONSHIP = "http://schemas.microsoft.com/office/2006/relationships/vbaProject"
const SIGNATURE_RELATIONSHIPS: ReadonlyMap<string, MacroSignatureFormat> = new Map([
	["http://schemas.microsoft.com/office/2006/relationships/vbaProjectSignature", "legacy"],
	["http://schemas.microsoft.com/office/2014/relationships/vbaProjectSignatureAgile", "agile"],
	["http://schemas.microsoft.com/office/2020/07/relationships/vbaProjectSignatureV3", "v3"]
])
const OFFICE_DOCUMENT_RELATIONSHIPS: ReadonlySet<string> = new Set([
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
	"http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument"
])

// Signature streams of a project storage in a compound file ([MS-OSHARED] §2.3.2; [MS-OFFCRYPTO] §2.5.3). Office
// writes "\x05DigitalSignatureEx" for the agile and "\x05DigitalSignatureExt" for the V3 signature;
// "\x05DigitalSignatureAgile" is accepted as agile too. Names compare as compound files do (upperName). Office reads
// them only in the binary containers (.doc, .xls, .ppt); an OOXML project's signatures are its related parts.
const SIGNATURE_STREAMS: ReadonlyMap<string, MacroSignatureFormat> = new Map([
	["\u0005DIGITALSIGNATURE", "legacy"],
	["\u0005DIGITALSIGNATUREEX", "agile"],
	["\u0005DIGITALSIGNATUREAGILE", "agile"],
	["\u0005DIGITALSIGNATUREEXT", "v3"]
])

// ODF macro directories and the macro signature (presence only in v1).
const ODF_PREFIXES = ["Basic/", "Dialogs/", "Scripts/"] as const
const ODF_MACRO_SIGNATURE = "META-INF/macrosignatures.xml"

// [MS-PPT] record types and the CurrentUserAtom header tokens (§2.3.2).
const PPT = Object.freeze({
	document: 0x03e8,
	vbaInfo: 0x03ff,
	vbaInfoAtom: 0x0400,
	docInfoList: 0x07d0,
	userEditAtom: 0x0ff5,
	currentUserAtom: 0x0ff6,
	externalOleObjectStorage: 0x1011,
	persistDirectoryAtom: 0x1772,
	encryptedToken: 0xf3d1c4df
})

// A refusal while locating or inspecting: the project is present and unreadable for `reason`.
export class MacroRefusal extends Error {
	constructor(reason: string) {
		super(reason)

		this.name = "MacroRefusal"
	}
}

function refuse(reason: string): never {
	throw new MacroRefusal(reason)
}

// Errors that mean "these bytes are malformed or over a limit", never a bug or an I/O failure.
export function isBadBytes(error: unknown): error is Error {
	return (
		error instanceof MacroRefusal ||
		error instanceof CfbError ||
		error instanceof ZipError ||
		error instanceof OpcError ||
		error instanceof XmlError ||
		error instanceof RangeError
	)
}

async function guarded(container: MacroContainer | undefined, locate: () => Promise<MacroLocation>): Promise<MacroLocation> {
	try {
		return await locate()
	} catch (error) {
		if (isBadBytes(error)) {
			return { kind: "unreadable", container, reason: error.message }
		}

		throw error
	}
}

// --- Digests ---

interface SubtleDigest {
	digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer>
}

function subtle(): SubtleDigest {
	const crypto: unknown = Reflect.get(globalThis, "crypto")
	const value: unknown = typeof crypto === "object" && crypto !== null ? Reflect.get(crypto, "subtle") : undefined

	if (typeof value !== "object" || value === null) {
		throw new Error("WebCrypto is not available")
	}

	return value as SubtleDigest
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await subtle().digest("SHA-256", bytes))
}

function hex(bytes: Uint8Array): string {
	let out = ""

	for (const byte of bytes) {
		out += byte.toString(16).padStart(2, "0")
	}

	return out
}

// SHA-256 of a project that is a set of streams rather than one byte string (a storage, ODF entries): each stream is
// hashed on its own (so at most one stream is held at a time), and the digest is taken over every (path, stream
// digest) pair in path order, each path length-prefixed in UTF-16 code units. Any change of a name or a byte changes
// it.
async function streamsDigest(paths: readonly string[], read: (path: string) => Promise<Uint8Array>): Promise<string> {
	const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
	const parts: Uint8Array[] = []
	let length = 0

	for (const path of sorted) {
		const head = new Uint8Array(4 + 2 * path.length)
		const view = new DataView(head.buffer)

		view.setUint32(0, path.length, true)

		for (let k = 0; k < path.length; k++) {
			view.setUint16(4 + 2 * k, path.charCodeAt(k), true)
		}

		const digest = await sha256(await read(path))

		parts.push(head, digest)
		length += head.length + digest.length
	}

	const all = new Uint8Array(length)
	let at = 0

	for (const part of parts) {
		all.set(part, at)
		at += part.length
	}

	return hex(await sha256(all))
}

// --- Compound-file projects ---

interface StreamAt {
	// Relative to the project root, names joined by "/".
	readonly path: string
	readonly entry: CfbEntry
}

// Every stream below `root` (signature streams of the root left out and returned apart), the declared sizes summed
// against the project cap before any is read. Two entries whose paths compare equal are refused: CfbFile.entry would
// see only one of them, so the project read here and the one a path lookup reads could differ.
function projectStreams(root: CfbEntry): { readonly streams: StreamAt[]; readonly signatures: StreamAt[] } {
	const streams: StreamAt[] = []
	const signatures: StreamAt[] = []
	const stack: { readonly entry: CfbEntry; readonly prefix: string }[] = [{ entry: root, prefix: "" }]
	const names = new Set<string>()
	let total = 0

	for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
		for (const child of item.entry.children) {
			const path = item.prefix + child.name
			const key = upperName(path)

			if (names.has(key)) {
				refuse("The macro project has two entries of the same name")
			}

			names.add(key)

			if (child.kind === "storage") {
				stack.push({ entry: child, prefix: `${path}/` })

				continue
			}

			if (child.kind !== "stream") {
				continue
			}

			if (item.prefix === "" && SIGNATURE_STREAMS.has(upperName(child.name))) {
				signatures.push({ path, entry: child })

				continue
			}

			total += child.size

			if (total > MACRO_PROJECT_LIMITS.projectBytes) {
				refuse("The macro project is larger than the limit")
			}

			streams.push({ path, entry: child })
		}
	}

	return { streams, signatures }
}

async function signatureBlob(format: MacroSignatureFormat, size: number, read: () => Promise<Uint8Array>): Promise<MacroSignatureBlob> {
	// A blob over the cap is never read: it is kept as an empty blob, which can never verify, so the file still shows
	// as signed but not validly.
	return { format, bytes: size > MACRO_SIGNATURE_LIMITS.blobBytes ? new Uint8Array(0) : await read() }
}

// A MacroSource over the project storage `root` of `cfb`. `digest` is the raw-bytes digest when the project is one
// byte string (the OOXML part, the .ppt storage); otherwise the streams are digested. Either way every stream is read
// once here, so a damaged chain is found now and read() cannot fail on it later. `signatures` are the blobs found
// outside the storage (the OOXML related parts); when given, signature streams inside it are ignored, as Office does.
async function cfbProjectSource(
	container: MacroContainer,
	cfb: CfbFile,
	root: CfbEntry,
	digest: string | undefined,
	signatures: readonly MacroSignatureBlob[] | undefined
): Promise<MacroSource> {
	const { streams, signatures: signatureStreams } = projectStreams(root)
	const byPath = new Map(streams.map(stream => [upperName(stream.path), stream.entry]))
	const read = (path: string): Promise<Uint8Array> => {
		const entry = byPath.get(upperName(path))

		return entry === undefined ? Promise.resolve(new Uint8Array(0)) : cfb.read(entry)
	}
	const paths = streams.map(stream => stream.path)
	let projectDigest = digest

	if (projectDigest === undefined) {
		projectDigest = await streamsDigest(paths, read)
	} else {
		for (const path of paths) {
			await read(path)
		}
	}

	const blobs = signatures === undefined ? [] : [...signatures]

	if (signatures === undefined) {
		const seen = new Set<MacroSignatureFormat>()

		// One blob per kind, the first found.
		for (const stream of signatureStreams) {
			const format = SIGNATURE_STREAMS.get(upperName(stream.entry.name))

			if (format !== undefined && !seen.has(format)) {
				seen.add(format)
				blobs.push(await signatureBlob(format, stream.entry.size, () => cfb.read(stream.entry)))
			}
		}
	}

	return {
		container,
		projectDigest,
		paths,
		read: path => {
			const entry = byPath.get(upperName(path))

			return entry === undefined ? Promise.resolve(undefined) : cfb.read(entry)
		},
		signatures: blobs
	}
}

// A project that is a compound file of its own (the OOXML vbaProject part, the .ppt embedded storage). `signatures` as
// for cfbProjectSource.
async function embeddedProject(
	container: MacroContainer,
	bytes: Uint8Array,
	signatures: readonly MacroSignatureBlob[] | undefined
): Promise<MacroSource> {
	if (bytes.length > MACRO_PROJECT_LIMITS.projectBytes) {
		refuse("The macro project is larger than the limit")
	}

	const cfb = await CfbFile.open(bytesSource(bytes))

	return cfbProjectSource(container, cfb, cfb.root, hex(await sha256(bytes)), signatures)
}

// --- OOXML ---

function declaredSize(entry: ZipEntry | undefined): number {
	return entry === undefined ? 0 : entry.uncompressedSize
}

// The main part of a package: the target of its officeDocument relationship.
async function mainPart(pkg: OpcPackage): Promise<string | undefined> {
	const relationships = await pkg.relationships("")

	return relationships.all.find(relationship => !relationship.external && OFFICE_DOCUMENT_RELATIONSHIPS.has(relationship.type))?.partName
}

// The project of an OOXML package: the target of the main part's vbaProject relationship, a compound file, and the
// signature parts related from it.
export function locateOoxml(pkg: OpcPackage): Promise<MacroLocation> {
	return guarded("ooxml", async () => {
		const main = await mainPart(pkg)

		if (main === undefined || !pkg.has(main)) {
			return NONE
		}

		const relationship = (await pkg.relationships(main)).byType(VBA_PROJECT_RELATIONSHIP).find(candidate => !candidate.external)

		if (relationship === undefined) {
			return NONE
		}

		const part = relationship.partName

		if (part === undefined || !pkg.has(part)) {
			refuse("The vbaProject relationship names no part of the package")
		}

		if (declaredSize(pkg.entry(part)) > MACRO_PROJECT_LIMITS.projectBytes) {
			refuse("The macro project is larger than the limit")
		}

		const signatures: MacroSignatureBlob[] = []
		const seen = new Set<MacroSignatureFormat>()

		for (const signature of (await pkg.relationships(part)).all) {
			const format = SIGNATURE_RELATIONSHIPS.get(signature.type)
			const name = signature.partName

			// One blob per kind, the first related, as Office reads them.
			if (format === undefined || signature.external || name === undefined || !pkg.has(name) || seen.has(format)) {
				continue
			}

			seen.add(format)
			signatures.push(await signatureBlob(format, declaredSize(pkg.entry(name)), () => pkg.read(name)))
		}

		return { kind: "located", source: await embeddedProject("ooxml", await pkg.read(part), signatures) }
	})
}

// --- ODF ---

function isOdfMacroEntry(name: string): boolean {
	return !name.endsWith("/") && ODF_PREFIXES.some(prefix => name.startsWith(prefix))
}

// The macro entries of an ODF package (Basic/, Dialogs/, Scripts/) and its macro signature. Paths are the zip entry
// names; Basic and Dialogs are parsed by basic/odf.ts, Scripts are only listed.
export function locateOdf(zip: ZipArchive): Promise<MacroLocation> {
	return guarded("odf", async () => {
		const entries = new Map<string, ZipEntry>()
		let total = 0

		for (const entry of zip.entries) {
			if (!isOdfMacroEntry(entry.name)) {
				continue
			}

			total += entry.uncompressedSize

			if (total > MACRO_PROJECT_LIMITS.projectBytes) {
				refuse("The macro project is larger than the limit")
			}

			entries.set(entry.name, entry)
		}

		if (entries.size === 0) {
			return NONE
		}

		const paths = [...entries.keys()]
		const projectDigest = await streamsDigest(paths, path => {
			const entry = entries.get(path)

			return entry === undefined ? Promise.resolve(new Uint8Array(0)) : zip.read(entry)
		})
		const signatureEntry = zip.get(ODF_MACRO_SIGNATURE)
		const signatures =
			signatureEntry === undefined
				? []
				: [await signatureBlob("odf", signatureEntry.uncompressedSize, () => zip.read(signatureEntry))]

		return {
			kind: "located",
			source: {
				container: "odf",
				projectDigest,
				paths,
				read: path => {
					const entry = entries.get(path)

					return entry === undefined ? Promise.resolve(undefined) : zip.read(entry)
				},
				signatures
			}
		}
	})
}

// --- .ppt ---

interface PptRecordHeader {
	readonly type: number
	readonly instance: number
	// The record's data: [start, end) of the stream.
	readonly start: number
	readonly end: number
}

// Random access to the PowerPoint Document stream by record ([MS-PPT] §2.3.1), counting every read against the
// budget. The stream is never read whole.
class PptStream {
	readonly #source: ByteSource
	#reads = 0

	constructor(source: ByteSource) {
		this.#source = source
	}

	async bytes(offset: number, length: number): Promise<Uint8Array> {
		if (++this.#reads > PPT_RECORD_BUDGET) {
			refuse("The presentation has more records than the limit")
		}

		if (!(offset >= 0 && length >= 0 && offset + length <= this.#source.size)) {
			refuse("A presentation record runs past the end of its stream")
		}

		return this.#source.read(offset, length)
	}

	// The record whose header is at `at`, its data within [at + 8, limit).
	async record(at: number, limit = this.#source.size): Promise<PptRecordHeader> {
		if (at + 8 > limit) {
			refuse("A presentation record runs past its container")
		}

		const head = await this.bytes(at, 8)
		const view = new DataView(head.buffer, head.byteOffset, 8)
		const length = view.getUint32(4, true)
		const start = at + 8

		if (length > limit - start) {
			refuse("A presentation record runs past its container")
		}

		return { type: view.getUint16(2, true), instance: view.getUint16(0, true) >> 4, start, end: start + length }
	}

	// The first child of `container` of `type`.
	async child(container: PptRecordHeader, type: number): Promise<PptRecordHeader | undefined> {
		for (let at = container.start; at + 8 <= container.end;) {
			const record = await this.record(at, container.end)

			if (record.type === type) {
				return record
			}

			at = record.end
		}

		return undefined
	}

	async u32s(record: PptRecordHeader, count: number): Promise<DataView> {
		if (record.end - record.start < 4 * count) {
			refuse("A presentation atom is too short")
		}

		const bytes = await this.bytes(record.start, 4 * count)

		return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	}
}

interface PptEdit {
	readonly offsetLastEdit: number
	readonly offsetPersistDirectory: number
	readonly docPersistIdRef: number
	readonly encryptSessionPersistIdRef: number
}

async function pptEdit(stream: PptStream, offset: number): Promise<PptEdit> {
	const record = await stream.record(offset)

	if (record.type !== PPT.userEditAtom || record.end - record.start < 0x1c) {
		refuse("The presentation has no UserEditAtom where its edit chain points")
	}

	const view = await stream.u32s(record, record.end - record.start >= 0x20 ? 8 : 7)

	return {
		offsetLastEdit: view.getUint32(8, true),
		offsetPersistDirectory: view.getUint32(12, true),
		docPersistIdRef: view.getUint32(16, true),
		encryptSessionPersistIdRef: view.byteLength >= 32 ? view.getUint32(28, true) : 0
	}
}

// The persist directory ([MS-PPT] §2.3.4-§2.3.6), looked up per id: the newest edit's directory naming an id
// wins. Directories are read once, at most PPT_DIRECTORY_BYTES of them together (checked before each is read, so
// overlapping or repeated directories cannot multiply the bytes held or scanned); no map of every id is built.
class PptPersist {
	readonly #directories: Uint8Array[]

	private constructor(directories: Uint8Array[]) {
		this.#directories = directories
	}

	static async read(stream: PptStream, edits: readonly PptEdit[]): Promise<PptPersist> {
		const directories: Uint8Array[] = []
		const seen = new Set<number>()
		let total = 0

		for (const edit of edits) {
			if (seen.has(edit.offsetPersistDirectory)) {
				continue
			}

			seen.add(edit.offsetPersistDirectory)

			const record = await stream.record(edit.offsetPersistDirectory)

			if (record.type !== PPT.persistDirectoryAtom) {
				refuse("The presentation has no PersistDirectoryAtom where an edit points")
			}

			total += record.end - record.start

			if (total > PPT_DIRECTORY_BYTES) {
				refuse("The presentation's persist directories are larger than the limit")
			}

			directories.push(await stream.bytes(record.start, record.end - record.start))
		}

		return new PptPersist(directories)
	}

	offset(id: number): number | undefined {
		for (const data of this.#directories) {
			const view = new DataView(data.buffer, data.byteOffset, data.byteLength)

			for (let at = 0; at + 4 <= data.length;) {
				const entry = view.getUint32(at, true)
				const first = entry & 0xfffff
				const count = entry >>> 20

				at += 4

				if (at + 4 * count > data.length) {
					refuse("A presentation persist directory entry runs past its atom")
				}

				if (id >= first && id < first + count) {
					return view.getUint32(at + 4 * (id - first), true)
				}

				at += 4 * count
			}
		}

		return undefined
	}
}

// Adler-32 (RFC 1950 §8.2) continued over `bytes`; sums are reduced every 5552 bytes, the most that cannot overflow.
function adler32(bytes: Uint8Array, adler: number): number {
	let a = adler & 0xffff
	let b = adler >>> 16

	for (let at = 0; at < bytes.length;) {
		const end = Math.min(bytes.length, at + 5552)

		for (; at < end; at++) {
			a += bytes[at]!
			b += a
		}

		a %= 65521
		b %= 65521
	}

	return ((b << 16) | a) >>> 0
}

// Inflates zlib data (RFC 1950), stopping as soon as the output passes `limit`: the output grows chunk by chunk and is
// never allocated from a declared size. The Adler-32 trailer is checked (the streaming inflater does not), so cut or
// damaged data is refused rather than read short. A stream ended by a sync flush has no trailer (endsInSyncFlush): it
// is taken only when its output is exactly `declared` bytes, and refused when no size was declared. Undefined for
// output past the limit or damaged data.
export function inflateBounded(body: Uint8Array, limit: number, declared?: number): Uint8Array | undefined {
	if (body.length < 6) {
		return undefined
	}

	const flushed = declared !== undefined && endsInSyncFlush(body)
	const chunks: Uint8Array[] = []
	let total = 0
	let adler = 1
	let over = false
	const inflater = new Unzlib(chunk => {
		total += chunk.length

		if (total > limit) {
			over = true

			return
		}

		if (!flushed) {
			adler = adler32(chunk, adler)
		}

		chunks.push(chunk)
	})

	try {
		for (let at = 0; at < body.length && !over; at += INFLATE_STEP) {
			const end = Math.min(body.length, at + INFLATE_STEP)

			inflater.push(body.subarray(at, end), end === body.length && !flushed)
		}
	} catch {
		return undefined
	}

	const tail = body.length - 4
	const expected = ((body[tail]! << 24) | (body[tail + 1]! << 16) | (body[tail + 2]! << 8) | body[tail + 3]!) >>> 0

	if (over || (flushed ? total !== declared : adler !== expected)) {
		return undefined
	}

	const out = new Uint8Array(total)
	let at = 0

	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.length
	}

	return out
}

// The bytes of an ExOleObjStg ([MS-PPT] §2.10.34-§2.10.36): stored, or zlib-compressed after its decompressed size,
// which bounds the inflate but is never allocated.
async function pptStorage(stream: PptStream, record: PptRecordHeader): Promise<Uint8Array> {
	const length = record.end - record.start

	if (record.instance === 0) {
		if (length > MACRO_PROJECT_LIMITS.projectBytes) {
			refuse("The macro project is larger than the limit")
		}

		return stream.bytes(record.start, length)
	}

	if (record.instance !== 1 || length < 4) {
		refuse("The presentation's macro storage is malformed")
	}

	if (length - 4 > MACRO_PROJECT_LIMITS.projectBytes) {
		refuse("The macro project is larger than the limit")
	}

	const declared = (await stream.u32s(record, 1)).getUint32(0, true)
	const inflated = inflateBounded(
		await stream.bytes(record.start + 4, length - 4),
		Math.min(declared, MACRO_PROJECT_LIMITS.pptInflateOutput),
		declared
	)

	if (inflated === undefined) {
		refuse("The presentation's macro storage is corrupt or inflates past the limit")
	}

	return inflated
}

// .ppt: CurrentUserAtom → UserEditAtom chain → persist directory → DocumentContainer → DocInfoListContainer →
// VBAInfoContainer → VBAInfoAtom.persistIdRef → ExOleObjStg, an embedded compound file whose root is the project.
async function locatePpt(cfb: CfbFile, documentEntry: CfbEntry): Promise<MacroLocation> {
	const userEntry = cfb.entry(["Current User"])

	if (userEntry === undefined || userEntry.kind !== "stream" || userEntry.size < 20) {
		refuse("The presentation has no Current User stream")
	}

	const head = await cfb.stream(userEntry).read(0, 20)
	const user = new DataView(head.buffer, head.byteOffset, 20)

	if (user.getUint16(2, true) !== PPT.currentUserAtom) {
		refuse("The presentation's Current User stream holds no CurrentUserAtom")
	}

	if (user.getUint32(12, true) === PPT.encryptedToken) {
		refuse("The presentation is encrypted")
	}

	const stream = new PptStream(cfb.stream(documentEntry))
	const edits: PptEdit[] = []
	const visited = new Set<number>()

	for (let offset = user.getUint32(16, true); ;) {
		if (visited.has(offset)) {
			refuse("The presentation's edit chain loops")
		}

		if (edits.length >= PPT_USER_EDITS) {
			refuse("The presentation has more edits than the limit")
		}

		visited.add(offset)

		const edit = await pptEdit(stream, offset)

		edits.push(edit)

		if (edit.offsetLastEdit === 0) {
			break
		}

		offset = edit.offsetLastEdit
	}

	const current = edits[0]

	if (current === undefined) {
		refuse("The presentation has no UserEditAtom")
	}

	if (current.encryptSessionPersistIdRef !== 0) {
		refuse("The presentation is encrypted")
	}

	const persist = await PptPersist.read(stream, edits)
	const documentOffset = persist.offset(current.docPersistIdRef)

	if (documentOffset === undefined) {
		refuse("The presentation's document is not in its persist directory")
	}

	const document = await stream.record(documentOffset)

	if (document.type !== PPT.document) {
		refuse("The presentation's document record is malformed")
	}

	const docInfo = await stream.child(document, PPT.docInfoList)
	const vbaInfo = docInfo === undefined ? undefined : await stream.child(docInfo, PPT.vbaInfo)
	const atom = vbaInfo === undefined ? undefined : await stream.child(vbaInfo, PPT.vbaInfoAtom)

	if (atom === undefined) {
		return NONE
	}

	// persistIdRef, fHasMacros, version. A project is located whenever one is named, whatever fHasMacros says, so a
	// cleared flag cannot hide it.
	const persistIdRef = (await stream.u32s(atom, 1)).getUint32(0, true)

	if (persistIdRef === 0) {
		return NONE
	}

	const storageOffset = persist.offset(persistIdRef)

	if (storageOffset === undefined) {
		refuse("The presentation's macro storage is not in its persist directory")
	}

	const storage = await stream.record(storageOffset)

	if (storage.type !== PPT.externalOleObjectStorage) {
		refuse("The presentation's macro storage is malformed")
	}

	return { kind: "located", source: await embeddedProject("ppt", await pptStorage(stream, storage), undefined) }
}

// --- Compound files ---

function stream(cfb: CfbFile, name: string): CfbEntry | undefined {
	const entry = cfb.entry([name])

	return entry?.kind === "stream" ? entry : undefined
}

// The project of a legacy binary file: a Word document's Macros storage, a workbook's _VBA_PROJECT_CUR storage, or a
// presentation's embedded project. Which applies follows the file's main stream.
export function locateCfb(cfb: CfbFile): Promise<MacroLocation> {
	const word = stream(cfb, "WordDocument")
	const workbook = stream(cfb, "Workbook") ?? stream(cfb, "Book")
	const presentation = stream(cfb, "PowerPoint Document")
	const container: MacroContainer | undefined =
		word !== undefined ? "doc" : workbook !== undefined ? "xls" : presentation !== undefined ? "ppt" : undefined

	return guarded(container, async () => {
		if (container === "ppt" && presentation !== undefined) {
			return locatePpt(cfb, presentation)
		}

		if (container !== "doc" && container !== "xls") {
			return NONE
		}

		const root = cfb.entry([container === "doc" ? "Macros" : "_VBA_PROJECT_CUR"])

		if (root === undefined || root.kind !== "storage") {
			return NONE
		}

		return { kind: "located", source: await cfbProjectSource(container, cfb, root, undefined, undefined) }
	})
}

// --- Any file ---

// A container opened for its macros: where its project is, and the opened container itself for the readers that
// follow (XLM, the ODF event parts), so nothing is opened twice.
export type OpenedMacroContainer =
	| { readonly kind: "none"; readonly location: MacroLocation }
	| { readonly kind: "cfb"; readonly location: MacroLocation; readonly cfb: CfbFile }
	// A zip: `pkg` when it has [Content_Types].xml (OOXML), always the archive itself.
	| { readonly kind: "zip"; readonly location: MacroLocation; readonly zip: ZipArchive; readonly pkg: OpcPackage | undefined }
	// A flat XML OpenDocument file with Basic: the whole document, which also carries its event bindings.
	| { readonly kind: "flat"; readonly location: MacroLocation; readonly document: Uint8Array }

const NOT_A_CONTAINER: OpenedMacroContainer = Object.freeze({ kind: "none", location: NONE })

// The one container dispatch: a compound file is a .doc, .xls or .ppt; a zip is looked at as both an OOXML package
// (when it has [Content_Types].xml) and an ODF package, because Office opens it by the first and LibreOffice by the
// second, and a project either one would run must not be hidden by the other. A zip holding both is unreadable. An XML
// file is looked at as a flat OpenDocument file (locateFlatOdf). Anything else has no project. A container that cannot be opened at all throws (isBadBytes tells those errors apart).
export async function openMacroContainer(source: ByteSource): Promise<OpenedMacroContainer> {
	const head = source.size >= 8 ? await source.read(0, 8) : new Uint8Array(0)

	if (isCompoundFile(head)) {
		const cfb = await CfbFile.open(source)

		return { kind: "cfb", location: await locateCfb(cfb), cfb }
	}

	if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b) {
		return source.size > 0 && isFlatOdf(await source.read(0, Math.min(source.size, FLAT_HEAD_BYTES)))
			? openFlatOdf(source)
			: NOT_A_CONTAINER
	}

	const zip = await ZipArchive.open(source)

	// OPC compares part names case-insensitively.
	if (!zip.entries.some(entry => entry.name.toLowerCase() === "[content_types].xml")) {
		return { kind: "zip", location: await locateOdf(zip), zip, pkg: undefined }
	}

	// OpcPackage has no factory over an open archive, so its central directory is read once more.
	const pkg = await OpcPackage.open(source)
	const ooxml = await locateOoxml(pkg)
	// locateOdf returns at once when the zip has no Basic/, Dialogs/ or Scripts/ entry.
	const odf = await locateOdf(zip)
	const location: MacroLocation =
		odf.kind === "none"
			? ooxml
			: ooxml.kind === "none"
				? odf
				: { kind: "unreadable", container: undefined, reason: "The file holds both an OOXML and an ODF macro project" }

	return { kind: "zip", location, zip, pkg }
}

// --- Flat ODF ---

// The bytes a flat document's first non-blank character is looked for in, and those scanned at once past the size a
// flat document is read whole at.
const FLAT_HEAD_BYTES = 64
const FLAT_SCAN_BYTES = 1024 * 1024

// Whether bytes contain marker, from `from`.
function includesBytes(bytes: Uint8Array, marker: Uint8Array, from = 0): boolean {
	const first = marker[0]

	for (let at = bytes.indexOf(first ?? 0, from); at >= 0 && at + marker.length <= bytes.length; at = bytes.indexOf(first ?? 0, at + 1)) {
		let k = 1

		while (k < marker.length && bytes[at + k] === marker[k]) {
			k++
		}

		if (k === marker.length) {
			return true
		}
	}

	return false
}

function hasBasicMarker(bytes: Uint8Array): boolean {
	return FLAT_BASIC_MARKERS.some(marker => includesBytes(bytes, marker))
}

// A flat document past the size read whole: scanned in overlapping chunks for a Basic library, never held whole.
async function scanForBasic(source: ByteSource): Promise<boolean> {
	const overlap = Math.max(...FLAT_BASIC_MARKERS.map(marker => marker.length)) - 1

	for (let at = 0; at < source.size; at += FLAT_SCAN_BYTES) {
		const start = Math.max(0, at - overlap)

		if (hasBasicMarker(await source.read(start, Math.min(source.size, at + FLAT_SCAN_BYTES) - start))) {
			return true
		}
	}

	return false
}

// A flat XML OpenDocument file (office:document): LibreOffice keeps its Basic libraries inline in office:scripts. They
// are read as the Basic/ parts a package would hold (basic/flat.ts), so the project is found, listed and refused as a
// package's is. A file that names no Basic library is parsed no further.
async function openFlatOdf(source: ByteSource): Promise<OpenedMacroContainer> {
	if (source.size > FLAT_MAX_BYTES) {
		return (await scanForBasic(source))
			? { kind: "none", location: { kind: "unreadable", container: "odf", reason: "The flat document is larger than the limit" } }
			: NOT_A_CONTAINER
	}

	const bytes = await source.read(0, source.size)

	if (!hasBasicMarker(bytes)) {
		return NOT_A_CONTAINER
	}

	return { kind: "flat", location: await locateFlatOdf(bytes), document: bytes }
}

// The Basic project of a flat document's bytes, as Basic/ parts. A file that names a Basic library but cannot be read
// is unreadable, never "none".
export function locateFlatOdf(bytes: Uint8Array): Promise<MacroLocation> {
	return guarded("odf", async () => {
		const document = parseXml(bytes)
		const namespaces = new Namespaces(document)
		const root = document.documentElement()

		if (root < 0 || !namespaces.is(root, OdfNs.office, "document")) {
			return NONE
		}

		let scripts = -1

		for (let child = document.firstChildElement(root); child >= 0 && scripts < 0; child = document.nextSiblingElement(child)) {
			if (namespaces.is(child, OdfNs.office, "scripts")) {
				scripts = child
			}
		}

		const parts = scripts < 0 ? [] : flatBasicParts(document, scripts, namespaces)

		if (parts.length === 0) {
			return NONE
		}

		const entries = new Map<string, Uint8Array>()
		let total = 0

		for (const part of parts) {
			total += part.bytes.length

			if (total > MACRO_PROJECT_LIMITS.projectBytes) {
				refuse("The macro project is larger than the limit")
			}

			entries.set(part.path, part.bytes)
		}

		const paths = [...entries.keys()]
		const read = (path: string): Promise<Uint8Array | undefined> => Promise.resolve(entries.get(path))

		return {
			kind: "located",
			source: {
				container: "odf",
				projectDigest: await streamsDigest(paths, async path => (await read(path)) ?? new Uint8Array(0)),
				paths,
				read,
				signatures: []
			}
		}
	})
}

// Locates the macro project of a document of any supported container from its bytes (openMacroContainer). Malformed
// bytes never throw: a container that cannot be opened is "unreadable".
export function locateMacroProject(source: ByteSource): Promise<MacroLocation> {
	return guarded(undefined, async () => (await openMacroContainer(source)).location)
}
