import { argon2idAsync } from "@noble/hashes/argon2.js"
import { Inflate, deflateSync, inflateSync } from "fflate"
import {
	BytePieces,
	DEFAULT_ZIP_LIMITS,
	ZipArchive,
	bytesSource,
	crc32,
	memorySink,
	writeZip,
	type ByteSource,
	type PartBytes,
	type ZipEntry,
	type ZipLimits,
	type ZipPlanItem
} from "../opc/index"
import { inflateInto } from "../opc/inflateIndex"
import { GATHER } from "../opc/pieces"
import { METHOD_DEFLATE, readEntryLayout } from "../opc/zipReader"
import type { DeflatedChunks, DeflatedPiece } from "../opc/zipWriter"
import { decodeBase64, encodeBase64, encodeUtf8, escapeAttribute } from "../xml/index"
import { blowfishCfbDecrypt } from "./blowfish"
import { ENCRYPTED_PACKAGE, MANIFEST_PATH, readManifest, type OdfArgon2Costs, type OdfManifest, type OdfManifestEntry } from "./manifest"
import { AES_CBC, AES_GCM, ARGON2ID, BLOWFISH, OWN_PACKAGE_LIMITS, PBKDF2 } from "./encryption"
import { OdfNs } from "./namespaces"

// Password-encrypted ODF packages (ODF 1.3 Part 2 §4.8–§4.12): opened into the plain package they hold, and the
// plain package as edited sealed again under the same password.
//
// Two layouts are read. Per entry: each stream deflated, then encrypted (AES-CBC with W3C padding or Blowfish
// CFB-64), its key PBKDF2 of the password's start-key digest, checked by a digest of its first 1024 decrypted bytes.
// Whole package (LibreOffice's ODF 1.4 Extended): the whole plain package deflated and encrypted as the one stream
// "encrypted-package", AES-GCM (the IV before the ciphertext, as XML Encryption 1.1 §5.2.4 lays it out) under an
// Argon2id key. A save keeps the source's layout: a whole package is sealed with its own key and fresh IVs; per
// entry is sealed under a PBKDF2 key from a SHA-256 start key with AES-256-GCM where every source stream was
// AES-GCM, else AES-256-CBC (what every LibreOffice since 3.4 opens), also for a Blowfish source. A whole package
// under another cipher than AES-GCM (LibreOffice development builds only) is sealed per entry with AES-256-CBC too.

export type OdfUnlockFailure =
	// No candidate key opened the check entry.
	| "wrongPassword"
	// A cipher, key derivation or cost this reader does not take (OpenPGP keys, the zip's own encryption).
	| "unsupported"
	// The password verified, then a stream did not decrypt, inflate or check.
	| "damaged"
	| "aborted"

export type OdfUnlock =
	| {
			readonly ok: true
			// The plain package: a zip without encrypted entries, its manifest without encryption data.
			readonly bytes: Uint8Array
			// verified: the whole package was one authenticated stream (AES-GCM), so nothing in it was changed, swapped,
			// added or removed; unchecked: per entry, where each stream is checked alone (a digest of its first KiB, or
			// its own tag) and nothing binds a stream to its name or detects one removed.
			readonly integrity: "verified" | "unchecked"
			readonly sealing: OdfSealing
	  }
	| OdfFailure

export interface OdfFailure {
	readonly ok: false
	readonly reason: OdfUnlockFailure
	readonly message: string
}

export interface OdfUnlockOptions {
	readonly signal?: { readonly aborted: boolean }
	// Merged over DEFAULT_ZIP_LIMITS: the decrypted streams are held to them.
	readonly limits?: Partial<ZipLimits>
}

export interface OdfSealOptions {
	// Raw deflate in place of fflate's (a native CompressionStream where the host has one).
	readonly deflate?: (data: Uint8Array) => Promise<Uint8Array>
}

// The key material a password-opened package is saved under; held where the document is.
export interface OdfSealing {
	readonly layout: "package" | "entries"
	// The plain package as an encrypted one.
	seal(plain: Uint8Array, options?: OdfSealOptions): Promise<Uint8Array>
}

const SHA256_START = "http://www.w3.org/2000/09/xmldsig#sha256"
const SHA256_CHECKSUM = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#sha256-1k"
const AES256_CBC = "http://www.w3.org/2001/04/xmlenc#aes256-cbc"
const AES256_GCM = "http://www.w3.org/2009/xmlenc11#aes256-gcm"
const CHECKSUM_BYTES = 1024
const GCM_IV = 12
const GCM_TAG = 16
const SEAL_ITERATIONS = 100_000
// Costs past these are refused: a file's manifest is untrusted, and a key derivation is not to exhaust the host.
const MAX_PBKDF2_ITERATIONS = 10_000_000
const MAX_ARGON2_MEMORY_KIB = 256 * 1024
const MAX_ARGON2_ITERATIONS = 64
const MAX_ARGON2_LANES = 64
// Each distinct key derivation of a package spends a share of these totals (PBKDF2 iterations, Argon2 KiB passes): a
// manifest of many streams, each under its own salt, is refused past them before any key is derived.
const MAX_TOTAL_PBKDF2_ITERATIONS = 10 * MAX_PBKDF2_ITERATIONS
const MAX_TOTAL_ARGON2_WORK = 4 * MAX_ARGON2_MEMORY_KIB * MAX_ARGON2_ITERATIONS
// Compressed bytes per inflate step: the output is checked against its bound between steps.
const INFLATE_STEP = 4096
// Deflate's longest match (258 bytes) takes at least two bits: no stream inflates to more times its size.
const MAX_INFLATE_RATIO = 1032

// --- WebCrypto, typed with the minimal shape used here (the package's lib has no DOM types) ---

interface CryptoKeyHandle {
	readonly type: string
}

type HashName = "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512"
type CipherParams =
	| { readonly name: "AES-CBC"; readonly iv: Uint8Array }
	| { readonly name: "AES-GCM"; readonly iv: Uint8Array; readonly tagLength: 128 }

interface SubtleLike {
	digest(algorithm: HashName, data: Uint8Array): Promise<ArrayBuffer>
	importKey(
		format: "raw",
		keyData: Uint8Array,
		algorithm: "AES-CBC" | "AES-GCM" | "PBKDF2",
		extractable: false,
		usages: readonly ("encrypt" | "decrypt" | "deriveBits")[]
	): Promise<CryptoKeyHandle>
	deriveBits(
		algorithm: { readonly name: "PBKDF2"; readonly hash: "SHA-1"; readonly salt: Uint8Array; readonly iterations: number },
		key: CryptoKeyHandle,
		length: number
	): Promise<ArrayBuffer>
	encrypt(algorithm: CipherParams, key: CryptoKeyHandle, data: Uint8Array): Promise<ArrayBuffer>
	decrypt(algorithm: CipherParams, key: CryptoKeyHandle, data: Uint8Array): Promise<ArrayBuffer>
}

interface CryptoLike {
	readonly subtle: SubtleLike
	getRandomValues(array: Uint8Array): Uint8Array
}

class Unsupported extends Error {}
class Damaged extends Error {}
class Aborted extends Error {}

function platform(): CryptoLike {
	const crypto: unknown = Reflect.get(globalThis, "crypto")
	const subtle: unknown = typeof crypto === "object" && crypto !== null ? Reflect.get(crypto, "subtle") : undefined

	if (typeof subtle !== "object" || subtle === null) throw new Unsupported("WebCrypto is not available here")

	return crypto as CryptoLike
}

function random(length: number): Uint8Array {
	return platform().getRandomValues(new Uint8Array(length))
}

async function digest(hash: HashName, data: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await platform().subtle.digest(hash, data))
}

// --- base64 (RFC 4648), as the manifest stores binary values ---

function fromBase64(text: string | undefined, what: string): Uint8Array {
	if (text === undefined || text.trim().length === 0) throw new Damaged(`The manifest has no ${what}`)

	const bytes = decodeBase64(text)

	if (bytes === null) throw new Damaged(`The manifest's ${what} is not base64`)

	return bytes
}

// --- start keys ---

// SHA-1 as the StarOffice/OpenOffice.org digest computed it for start keys: a message whose length is 52 to 55
// modulo 64 was padded with one block too many (its 0x80 word left no room for the length, by its count).
// LibreOffice tries it after the true SHA-1 for packages with a SHA-1 start key; elsewhere the two agree.
function legacySha1(message: Uint8Array): Uint8Array | undefined {
	const tail = message.length % 64

	if (tail < 52 || tail > 55) return undefined

	const blocks = Math.floor(message.length / 64) + 2
	const padded = new Uint8Array(blocks * 64)

	padded.set(message)
	padded[message.length] = 0x80

	const view = new DataView(padded.buffer)
	const bits = message.length * 8

	view.setUint32(padded.length - 8, Math.floor(bits / 0x1_0000_0000))
	view.setUint32(padded.length - 4, bits >>> 0)

	const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
	const w = new Uint32Array(80)

	for (let block = 0; block < blocks; block++) {
		for (let index = 0; index < 16; index++) w[index] = view.getUint32(block * 64 + index * 4)

		for (let index = 16; index < 80; index++) {
			const x = (w[index - 3] ?? 0) ^ (w[index - 8] ?? 0) ^ (w[index - 14] ?? 0) ^ (w[index - 16] ?? 0)

			w[index] = (x << 1) | (x >>> 31)
		}

		let [a, b, c, d, e] = h as [number, number, number, number, number]

		for (let index = 0; index < 80; index++) {
			const f = index < 20 ? (b & c) | (~b & d) : index < 40 ? b ^ c ^ d : index < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d
			const k = index < 20 ? 0x5a827999 : index < 40 ? 0x6ed9eba1 : index < 60 ? 0x8f1bbcdc : 0xca62c1d6
			const temp = (((a << 5) | (a >>> 27)) + f + e + k + (w[index] ?? 0)) >>> 0

			e = d
			d = c
			c = ((b << 30) | (b >>> 2)) >>> 0
			b = a
			a = temp
		}

		h[0] = ((h[0] ?? 0) + a) >>> 0
		h[1] = ((h[1] ?? 0) + b) >>> 0
		h[2] = ((h[2] ?? 0) + c) >>> 0
		h[3] = ((h[3] ?? 0) + d) >>> 0
		h[4] = ((h[4] ?? 0) + e) >>> 0
	}

	const out = new Uint8Array(20)
	const outView = new DataView(out.buffer)

	h.forEach((word, index) => outView.setUint32(index * 4, word))

	return out
}

// Windows-1252's bytes 0x80–0x9F by the character they stand for (five are unassigned); a character Windows-1252
// does not have becomes "?", as the conversion LibreOffice uses gives it.
const CP1252_HIGH: ReadonlyMap<number, number> = new Map(
	[
		0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0, 0, 0x2018, 0x2019,
		0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178
	]
		.map((code, index) => [code, 0x80 + index] as const)
		.filter(([code]) => code !== 0)
)

function windows1252(text: string): Uint8Array {
	const out: number[] = []

	for (const char of text) {
		const code = char.codePointAt(0) ?? 0x3f

		out.push(code < 0x80 || (code >= 0xa0 && code <= 0xff) ? code : (CP1252_HIGH.get(code) ?? 0x3f))
	}

	return Uint8Array.from(out)
}

type StartHash = "SHA-1" | "SHA-256" | "SHA-512"

function startHashOf(name: string | undefined): StartHash | undefined {
	switch (name) {
		case undefined:
		case "SHA1":
		case "http://www.w3.org/2000/09/xmldsig#sha1":
			return "SHA-1"
		case "SHA256":
		case "http://www.w3.org/2000/09/xmldsig#sha256":
		case "http://www.w3.org/2001/04/xmlenc#sha256":
			return "SHA-256"
		case "http://www.w3.org/2001/04/xmlenc#sha512":
			return "SHA-512"
		default:
			return undefined
	}
}

// The start keys a password may have been turned into, most likely first. A SHA-1 start key was the password's
// UTF-8 under true SHA-1 or the legacy digest, or (StarOffice 6 formats) its Windows-1252 under the legacy digest.
async function startKeys(password: string, hash: StartHash): Promise<Uint8Array[]> {
	const utf8 = encodeUtf8(password)

	if (hash !== "SHA-1") return [await digest(hash, utf8)]

	const keys = [await digest("SHA-1", utf8)]
	const legacy = legacySha1(utf8)

	if (legacy !== undefined) keys.push(legacy)

	const cp1252 = windows1252(password)

	if (cp1252.length !== utf8.length || cp1252.some((byte, index) => byte !== utf8[index])) {
		keys.push(legacySha1(cp1252) ?? (await digest("SHA-1", cp1252)))
	}

	return keys
}

// --- schemes ---

type Cipher = "blowfish" | "aes-cbc" | "aes-gcm"

type Derivation =
	| { readonly kind: "pbkdf2"; readonly iterations: number; readonly salt: Uint8Array }
	| { readonly kind: "argon2id"; readonly costs: OdfArgon2Costs; readonly salt: Uint8Array }

interface EntryScheme {
	readonly path: string
	readonly entry: ZipEntry
	readonly cipher: Cipher
	readonly keySize: number
	readonly iv: Uint8Array
	readonly derivation: Derivation
	readonly startHash: StartHash
	readonly startKeySize: number | undefined
	readonly checksum: { readonly hash: "SHA-1" | "SHA-256"; readonly value: Uint8Array } | undefined
	// manifest:size: the stream's plain size.
	readonly size: number | undefined
}

function checksumHashOf(type: string | undefined): "SHA-1" | "SHA-256" | undefined | null {
	switch (type) {
		case undefined:
			return undefined
		case "SHA1/1K":
		case "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#sha1-1k":
			return "SHA-1"
		case SHA256_CHECKSUM:
			return "SHA-256"
		default:
			return null
	}
}

function schemeOf(manifestEntry: OdfManifestEntry, entry: ZipEntry): EntryScheme {
	const encryption = manifestEntry.encryption

	if (encryption === undefined) throw new Damaged("An entry is not encrypted")

	const algorithm = encryption.algorithm ?? ""
	const cbc = AES_CBC.exec(algorithm)
	const gcm = AES_GCM.exec(algorithm)
	const cipher: Cipher | undefined = algorithm === BLOWFISH ? "blowfish" : cbc !== null ? "aes-cbc" : gcm !== null ? "aes-gcm" : undefined

	if (cipher === undefined) throw new Unsupported(`The cipher ${algorithm || "(none)"}`)

	const aesBits = cbc?.[1] ?? gcm?.[1]
	const keySize = aesBits === undefined ? (encryption.keySize ?? 16) : Number(aesBits) / 8

	if (cipher === "blowfish" && (keySize < 1 || keySize > 56)) throw new Unsupported("A Blowfish key of that size")

	const derivationName = encryption.keyDerivation ?? ""
	const salt = fromBase64(encryption.salt, "salt")
	let derivation: Derivation

	if (PBKDF2.test(derivationName)) {
		const iterations = encryption.iterationCount

		if (iterations === undefined || iterations < 1) throw new Damaged("The key derivation has no iteration count")
		if (iterations > MAX_PBKDF2_ITERATIONS) throw new Unsupported("A key derivation of that cost")

		derivation = { kind: "pbkdf2", iterations, salt }
	} else if (ARGON2ID.test(derivationName)) {
		const costs = encryption.argon2

		if (costs === undefined) throw new Damaged("The key derivation has no Argon2 costs")
		if (
			costs.memory > MAX_ARGON2_MEMORY_KIB ||
			costs.iterations > MAX_ARGON2_ITERATIONS ||
			costs.lanes > MAX_ARGON2_LANES ||
			costs.iterations < 1 ||
			costs.lanes < 1 ||
			costs.memory < 8 * costs.lanes
		)
			throw new Unsupported("A key derivation of that cost")

		derivation = { kind: "argon2id", costs, salt }
	} else {
		throw new Unsupported(`The key derivation ${derivationName || "(none)"}`)
	}

	const startHash = startHashOf(encryption.startKeyGeneration)

	if (startHash === undefined) throw new Unsupported(`The start key ${encryption.startKeyGeneration ?? ""}`)

	const checksumHash = checksumHashOf(encryption.checksumType)

	if (checksumHash === null) throw new Unsupported(`The checksum ${encryption.checksumType ?? ""}`)

	const iv = fromBase64(encryption.initialisationVector, "initialisation vector")

	if (cipher === "blowfish" ? iv.length !== 8 : cipher === "aes-cbc" ? iv.length !== 16 : iv.length < 12) {
		throw new Damaged("The initialisation vector has the wrong length")
	}

	return {
		path: manifestEntry.fullPath,
		entry,
		cipher,
		keySize,
		iv,
		derivation,
		startHash,
		startKeySize: encryption.startKeySize,
		checksum: checksumHash === undefined ? undefined : { hash: checksumHash, value: fromBase64(encryption.checksum, "checksum") },
		size: manifestEntry.size
	}
}

// Streams whose keys derive alike share one key.
function derivationId(scheme: EntryScheme): string {
	const derivation = scheme.derivation

	return [
		scheme.keySize,
		scheme.startKeySize ?? "",
		encodeBase64(derivation.salt),
		derivation.kind === "pbkdf2"
			? derivation.iterations
			: `${String(derivation.costs.iterations)}/${String(derivation.costs.memory)}/${String(derivation.costs.lanes)}`
	].join(":")
}

// Refuses a package whose distinct key derivations together cost past the totals.
function checkDerivationBudget(schemes: readonly EntryScheme[]): void {
	const seen = new Set<string>()
	let share = 0

	for (const scheme of schemes) {
		const id = derivationId(scheme)

		if (seen.has(id)) continue

		seen.add(id)

		const derivation = scheme.derivation

		share +=
			derivation.kind === "pbkdf2"
				? derivation.iterations / MAX_TOTAL_PBKDF2_ITERATIONS
				: (derivation.costs.iterations * derivation.costs.memory) / MAX_TOTAL_ARGON2_WORK

		if (share > 1) throw new Unsupported("Key derivations of that total cost")
	}
}

async function deriveKey(startKey: Uint8Array, scheme: EntryScheme, signal?: { readonly aborted: boolean }): Promise<Uint8Array> {
	const material =
		scheme.startKeySize !== undefined && scheme.startKeySize < startKey.length ? startKey.subarray(0, scheme.startKeySize) : startKey
	const derivation = scheme.derivation

	if (derivation.kind === "argon2id") {
		return argon2idAsync(material, derivation.salt, {
			t: derivation.costs.iterations,
			m: derivation.costs.memory,
			p: derivation.costs.lanes,
			dkLen: scheme.keySize,
			asyncTick: 10,
			onProgress: () => {
				if (signal?.aborted === true) throw new Aborted()
			}
		})
	}

	const subtle = platform().subtle
	const base = await subtle.importKey("raw", material, "PBKDF2", false, ["deriveBits"])

	return new Uint8Array(
		await subtle.deriveBits(
			{ name: "PBKDF2", hash: "SHA-1", salt: derivation.salt, iterations: derivation.iterations },
			base,
			scheme.keySize * 8
		)
	)
}

// AES-CBC with W3C XML Encryption padding (any filler, the last byte its length): WebCrypto checks PKCS#7 padding,
// so one block is added whose plaintext is a whole PKCS#7 padding block, and the stream's own padding is cut here.
async function decryptCbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array | undefined> {
	if (data.length === 0 || data.length % 16 !== 0) return undefined

	const subtle = platform().subtle
	const handle = await subtle.importKey("raw", key, "AES-CBC", false, ["encrypt", "decrypt"])
	const last = data.subarray(data.length - 16)
	const filler = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv: last }, handle, new Uint8Array(16).fill(16))).subarray(0, 16)
	const extended = new Uint8Array(data.length + 16)

	extended.set(data)
	extended.set(filler, data.length)

	const plain = new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, handle, extended))
	const pad = plain[plain.length - 1] ?? 0

	return pad < 1 || pad > 16 ? undefined : plain.subarray(0, plain.length - pad)
}

async function decryptGcm(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array | undefined> {
	// The IV comes first; a stream without it is read with the manifest's.
	const prefixed = data.length >= iv.length + GCM_TAG && iv.every((byte, index) => data[index] === byte)
	const body = prefixed ? data.subarray(iv.length) : data

	if (body.length < GCM_TAG) return undefined

	const subtle = platform().subtle
	const handle = await subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"])

	try {
		return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, tagLength: 128 }, handle, body))
	} catch {
		return undefined
	}
}

// A stream decrypted and checked with `key` (still deflated); undefined when the key does not open it.
async function decryptStream(scheme: EntryScheme, key: Uint8Array, data: Uint8Array): Promise<Uint8Array | undefined> {
	let plain: Uint8Array | undefined

	try {
		plain =
			scheme.cipher === "blowfish"
				? blowfishCfbDecrypt(key, scheme.iv, data)
				: scheme.cipher === "aes-cbc"
					? await decryptCbc(key, scheme.iv, data)
					: await decryptGcm(key, scheme.iv, data)
	} catch (error) {
		if (error instanceof Unsupported) throw error

		return undefined
	}

	if (plain === undefined) return undefined

	if (scheme.checksum !== undefined) {
		const sum = await digest(scheme.checksum.hash, plain.subarray(0, CHECKSUM_BYTES))

		if (sum.length !== scheme.checksum.value.length || sum.some((byte, index) => byte !== scheme.checksum?.value[index]))
			return undefined
	}

	return plain
}

// A stream decrypted, checked and inflated with `key`; undefined when the key does not open it.
async function openStream(scheme: EntryScheme, key: Uint8Array, data: Uint8Array, limit: number): Promise<Uint8Array | undefined> {
	const plain = await decryptStream(scheme, key, data)

	if (plain === undefined) return undefined

	// Streams are deflated before they are encrypted; one that was not is its manifest size as it is.
	return (await inflateWhole(plain, limit, scheme.size)) ?? (plain.length === scheme.size ? plain : undefined)
}

// `data` inflated, or undefined when it is not one whole deflate stream or inflates past `limit` or `size` (its size as
// the manifest states it). Straight into a buffer of that size where the limit allows it and the stream can fill it:
// the manifest is untrusted, and its figure alone reserves nothing.
async function inflateWhole(data: Uint8Array, limit: number, size: number | undefined): Promise<Uint8Array | undefined> {
	const out = size !== undefined && size <= Math.min(limit, data.length * MAX_INFLATE_RATIO) ? allocated(size) : undefined

	if (out === undefined) return inflateBounded(data, Math.min(limit, size ?? limit))

	let produced: number

	try {
		produced = await inflateInto(bytesSource(data), out, () => undefined)
	} catch {
		return undefined
	}

	// A shorter stream is taken as it is, in a buffer of its own length.
	return produced < 0 ? undefined : produced === out.length ? out : out.slice(0, produced)
}

// A buffer of `size` bytes, or undefined where the host has no room for it.
function allocated(size: number): Uint8Array | undefined {
	try {
		return new Uint8Array(size)
	} catch {
		return undefined
	}
}

// A stream decrypted and checked with `key`, for the plain package: its deflate stream as it is, inflated only for
// its CRC-32 and size (nothing inflated is kept), or its bytes where it was not deflated; undefined when the key
// does not open it.
async function openEntry(
	scheme: EntryScheme,
	key: Uint8Array,
	data: Uint8Array,
	limit: number
): Promise<DeflatedPiece | Uint8Array | undefined> {
	const plain = await decryptStream(scheme, key, data)

	if (plain === undefined) return undefined

	let crc = 0
	const size = inflateWalk(plain, Math.min(limit, scheme.size ?? limit), chunk => {
		crc = crc32(chunk, crc)
	})

	if (size !== undefined) return { deflated: plain, crc, size, final: true }

	return plain.length === scheme.size ? plain : undefined
}

function inflateBounded(data: Uint8Array, limit: number): Uint8Array | undefined {
	const chunks: Uint8Array[] = []
	const total = inflateWalk(data, limit, chunk => {
		chunks.push(chunk)
	})

	if (total === undefined) return undefined

	const out = new Uint8Array(total)
	let at = 0

	for (const chunk of chunks) {
		out.set(chunk, at)
		at += chunk.length
	}

	return out
}

// `data` inflated a step at a time, each inflated chunk handed to `take`: the inflated size, or undefined when
// `data` is not one whole deflate stream or inflates past `limit`.
function inflateWalk(data: Uint8Array, limit: number, take: (chunk: Uint8Array) => void): number | undefined {
	let total = 0
	let over = false
	let ended = false
	const inflater = new Inflate((chunk, final) => {
		total += chunk.length

		if (total > limit) over = true
		else take(chunk)

		if (final) ended = true
	})

	try {
		if (data.length === 0) inflater.push(new Uint8Array(0), true)

		for (let at = 0; at < data.length && !over; at += INFLATE_STEP) {
			const end = Math.min(data.length, at + INFLATE_STEP)

			inflater.push(data.subarray(at, end), end === data.length)
		}
	} catch {
		return undefined
	}

	return over || !ended ? undefined : total
}

function deflateWith(options: OdfSealOptions | undefined, data: Uint8Array): Promise<Uint8Array> {
	return options?.deflate !== undefined ? options.deflate(data) : Promise.resolve(deflateSync(data, { level: 6 }))
}

// --- unlock ---

function failure(reason: OdfUnlockFailure, message: string): OdfFailure {
	return { ok: false, reason, message }
}

// Opens a password-encrypted package. Not encrypted at all reads as "damaged" (there is nothing to unlock).
export async function unlockOdfPackage(source: ByteSource, password: string, options: OdfUnlockOptions = {}): Promise<OdfUnlock> {
	return guarded(() => unlock(source, password, options))
}

export type OdfPasswordCheck = { readonly ok: true } | OdfFailure

// Whether `password` opens a password-encrypted package, from its check stream alone: decrypted (and inflated only
// where it has neither a tag nor a digest), the other streams left as they are and nothing translated.
export async function checkOdfPassword(source: ByteSource, password: string, options: OdfUnlockOptions = {}): Promise<OdfPasswordCheck> {
	return guarded(async () => {
		const verified = await verify(source, password, options, async (scheme, key, data, limit) =>
			scheme.cipher === "aes-gcm" || scheme.checksum !== undefined
				? await decryptStream(scheme, key, data)
				: await openStream(scheme, key, data, limit)
		)

		return verified.ok ? { ok: true } : verified
	})
}

async function guarded<T>(run: () => Promise<T>): Promise<T | OdfFailure> {
	try {
		return await run()
	} catch (error) {
		if (error instanceof Aborted) return failure("aborted", "Aborted")
		if (error instanceof Unsupported) return failure("unsupported", error.message)
		if (error instanceof Damaged) return failure("damaged", error.message)

		throw error
	}
}

// `whole`: the package is the one stream "encrypted-package".
type StreamOpener<T> = (scheme: EntryScheme, key: Uint8Array, data: Uint8Array, limit: number, whole: boolean) => Promise<T | undefined>

interface Verified<T> {
	readonly ok: true
	readonly archive: ZipArchive
	readonly manifest: OdfManifest
	readonly limits: ZipLimits
	readonly schemes: readonly EntryScheme[]
	readonly whole: boolean
	readonly check: EntryScheme
	readonly startKey: Uint8Array
	// The check stream as `open` gave it.
	readonly checked: T
	keyFor(startKey: Uint8Array, scheme: EntryScheme): Promise<Uint8Array>
}

// The package's encrypted streams read from its manifest, and the password tried on the smallest of them.
async function verify<T>(
	source: ByteSource,
	password: string,
	options: OdfUnlockOptions,
	open: StreamOpener<T>
): Promise<Verified<T> | OdfFailure> {
	const limits: ZipLimits = { ...DEFAULT_ZIP_LIMITS, ...options.limits }
	let archive: ZipArchive

	try {
		archive = await ZipArchive.open(source, { limits })
	} catch {
		throw new Damaged("Not a readable zip archive")
	}

	const manifestEntry = archive.get(MANIFEST_PATH)

	if (manifestEntry === undefined) throw new Damaged("The package has no manifest")

	let manifest: OdfManifest

	try {
		manifest = await readManifest(archive, manifestEntry)
	} catch {
		throw new Damaged("The manifest is not readable")
	}

	if (manifest.keyInfo) throw new Unsupported("The package is encrypted with OpenPGP keys")
	if (archive.entries.some(entry => (entry.flags & 1) !== 0)) throw new Unsupported("Zip-level encryption")

	const schemes: EntryScheme[] = []

	for (const entry of manifest.entries) {
		if (entry.encryption === undefined) continue

		const zipEntry = archive.get(entry.fullPath)

		if (zipEntry === undefined) throw new Damaged(`The package has no ${entry.fullPath}`)

		schemes.push(schemeOf(entry, zipEntry))
	}

	if (schemes.length === 0) throw new Damaged("The package is not encrypted")

	const whole = schemes.length === 1 && schemes[0]?.path === ENCRYPTED_PACKAGE
	// The smallest stream checks the password; streams with a digest or a tag first.
	const check = [...schemes].sort(
		(a, b) =>
			Number(a.checksum === undefined && a.cipher !== "aes-gcm") - Number(b.checksum === undefined && b.cipher !== "aes-gcm") ||
			a.entry.compressedSize - b.entry.compressedSize
	)[0]

	if (check === undefined) throw new Damaged("The package is not encrypted")

	checkDerivationBudget(schemes)

	const signal = options.signal
	const keys = new Map<string, Uint8Array>()
	const keyFor = async (startKey: Uint8Array, scheme: EntryScheme): Promise<Uint8Array> => {
		const id = derivationId(scheme)
		const known = keys.get(id)

		if (known !== undefined) return known

		if (signal?.aborted === true) throw new Aborted()

		const key = await deriveKey(startKey, scheme, signal)

		keys.set(id, key)

		return key
	}

	const checkData = await archive.read(check.entry)

	for (const candidate of await startKeys(password, check.startHash)) {
		keys.clear()

		const checked = await open(check, await keyFor(candidate, check), checkData, limits.maxEntryUncompressed, whole)

		if (checked !== undefined) {
			return { ok: true, archive, manifest, limits, schemes, whole, check, startKey: candidate, checked, keyFor }
		}
	}

	return failure("wrongPassword", "The password does not open the package")
}

async function unlock(source: ByteSource, password: string, options: OdfUnlockOptions): Promise<OdfUnlock> {
	// The whole package is inflated to be read; per entry, each stream is kept deflated for the plain package.
	const verified = await verify<DeflatedPiece | Uint8Array>(source, password, options, (scheme, key, data, limit, whole) =>
		whole ? openStream(scheme, key, data, limit) : openEntry(scheme, key, data, limit)
	)

	if (!verified.ok) return verified

	const { archive, manifest, limits, schemes, whole, check, startKey, checked, keyFor } = verified
	const signal = options.signal
	let total = 0
	const budget = <T extends DeflatedPiece | Uint8Array>(opened: T): T => {
		total += opened instanceof Uint8Array ? opened.length : opened.size

		if (total > limits.maxTotalUncompressed) throw new Unsupported("The package inflates past the size limit")

		return opened
	}
	// Only the whole package is authenticated as one: per entry, each stream is checked alone, and a stream swapped
	// with another's encryption data, or removed with its manifest entry, goes unnoticed.
	const integrity = whole && check.cipher === "aes-gcm" ? "verified" : "unchecked"

	if (whole) {
		// Opened inflated (openStream).
		if (!(checked instanceof Uint8Array)) throw new Damaged("The package does not decrypt")

		const inner = budget(checked)
		// The package layout is written under AES-GCM only.
		const sealing =
			check.cipher === "aes-gcm"
				? await packageSealing(check, await keyFor(startKey, check), manifest, rootMediaType(manifest))
				: await entriesSealing(password, "aes-cbc")

		return { ok: true, bytes: inner, integrity, sealing }
	}

	const plain = new Map<string, DeflatedPiece | Uint8Array>()

	plain.set(check.path, budget(checked))

	for (const scheme of schemes) {
		if (plain.has(scheme.path)) continue
		if (signal?.aborted === true) throw new Aborted()
		// Every stream was encrypted from the same password, under the start-key digest the manifest names.
		if (scheme.startHash !== check.startHash) throw new Unsupported("Streams under different start keys")

		const opened = await openEntry(
			scheme,
			await keyFor(startKey, scheme),
			await archive.read(scheme.entry),
			limits.maxEntryUncompressed
		)

		if (opened === undefined) throw new Damaged(`${scheme.path} does not decrypt`)

		plain.set(scheme.path, budget(opened))
	}

	const bytes = await plainPackage(archive, manifest, plain, schemes)
	// A reader that opened AES-GCM streams reads them again: their tags are kept.
	const sealing = await entriesSealing(password, schemes.every(scheme => scheme.cipher === "aes-gcm") ? "aes-gcm" : "aes-cbc")

	return { ok: true, bytes, integrity, sealing }
}

function rootMediaType(manifest: OdfManifest): string {
	return manifest.entries.find(entry => entry.fullPath === ENCRYPTED_PACKAGE)?.mediaType ?? ""
}

// The decrypted streams in the archive's order, the rest copied as they are, under a manifest without encryption data.
// A deflated stream goes in as its deflate data, never deflated again.
async function plainPackage(
	archive: ZipArchive,
	manifest: OdfManifest,
	plain: ReadonlyMap<string, DeflatedPiece | Uint8Array>,
	schemes: readonly EntryScheme[]
): Promise<Uint8Array> {
	const compressed = new Map(schemes.map(scheme => [scheme.path, scheme.entry.compressedSize]))
	const items: ZipPlanItem[] = []

	for (const entry of archive.entries) {
		const bytes = plain.get(entry.name)

		if (entry.name === MANIFEST_PATH) {
			items.push({ kind: "data", name: entry.name, bytes: plainManifest(manifest), compress: true })
		} else if (bytes === undefined) {
			items.push({ kind: "copy", entry })
		} else if (!(bytes instanceof Uint8Array)) {
			items.push({ kind: "data", name: entry.name, bytes: deflatedChunks(bytes), compress: true })
		} else {
			// Deflated again only where the stream deflated well before (pictures did not).
			items.push({ kind: "data", name: entry.name, bytes, compress: (compressed.get(entry.name) ?? 0) * 10 < bytes.length * 9 })
		}
	}

	const sink = memorySink()

	await writeZip({ items }, archive, sink, { level: 1 })

	return sink.bytes()
}

// One whole deflate stream as an entry's content: spliced in as it is; inflated only if read raw.
function deflatedChunks(piece: DeflatedPiece): DeflatedChunks {
	return {
		length: piece.size,
		async *pieces() {
			yield piece
		},
		async *chunks() {
			yield inflateSync(piece.deflated)
		}
	}
}

function manifestHead(version: string | undefined, loext: boolean): string {
	return (
		`<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest xmlns:manifest="${OdfNs.manifest}"` +
		(version === undefined ? "" : ` manifest:version="${escapeAttribute(version)}"`) +
		(loext ? ` xmlns:loext="${OdfNs.loext}"` : "") +
		">\n"
	)
}

function entryHead(entry: Pick<OdfManifestEntry, "fullPath" | "mediaType" | "version" | "preferredViewMode">, size?: number): string {
	let xml = ` <manifest:file-entry manifest:full-path="${escapeAttribute(entry.fullPath)}"`

	if (entry.version !== undefined) xml += ` manifest:version="${escapeAttribute(entry.version)}"`

	xml += ` manifest:media-type="${escapeAttribute(entry.mediaType)}"`

	if (entry.preferredViewMode !== undefined) xml += ` manifest:preferred-view-mode="${escapeAttribute(entry.preferredViewMode)}"`
	if (size !== undefined) xml += ` manifest:size="${String(size)}"`

	return xml
}

function plainManifest(manifest: OdfManifest): Uint8Array {
	let xml = manifestHead(manifest.version, false)

	for (const entry of manifest.entries) xml += `${entryHead(entry)}/>\n`

	return encodeUtf8(`${xml}</manifest:manifest>\n`)
}

// --- seal ---

const DIRECTORY = /\/$/u

async function packageSealing(scheme: EntryScheme, key: Uint8Array, manifest: OdfManifest, mediaType: string): Promise<OdfSealing> {
	const subtle = platform().subtle
	const handle = await subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"])
	const source = manifest.entries.find(entry => entry.fullPath === ENCRYPTED_PACKAGE)?.encryption
	const derivation = scheme.derivation

	return {
		layout: "package",
		async seal(plain, options) {
			const archive = await ZipArchive.open(bytesSource(plain), { limits: OWN_PACKAGE_LIMITS })
			const mimetypeEntry = archive.get("mimetype")
			const mimetype = mimetypeEntry === undefined ? encodeUtf8(mediaType) : await archive.read(mimetypeEntry)
			const iv = random(GCM_IV)
			const ciphertext = new Uint8Array(
				await subtle.encrypt({ name: "AES-GCM", iv, tagLength: 128 }, handle, await deflateWith(options, plain))
			)

			let key = `   <manifest:key-derivation manifest:key-derivation-name="${escapeAttribute(source?.keyDerivation ?? "")}"`

			if (derivation.kind === "argon2id") {
				key += ` loext:argon2-iterations="${String(derivation.costs.iterations)}" loext:argon2-memory="${String(derivation.costs.memory)}" loext:argon2-lanes="${String(derivation.costs.lanes)}"`
			} else {
				key += ` manifest:iteration-count="${String(derivation.iterations)}"`
			}

			key += ` manifest:salt="${encodeBase64(derivation.salt)}" manifest:key-size="${String(scheme.keySize)}"/>\n`

			const start =
				source?.startKeyGeneration === undefined
					? ""
					: `   <manifest:start-key-generation manifest:start-key-generation-name="${escapeAttribute(source.startKeyGeneration)}"${scheme.startKeySize === undefined ? "" : ` manifest:key-size="${String(scheme.startKeySize)}"`}/>\n`
			const xml =
				manifestHead(manifest.version, true) +
				`${entryHead({ fullPath: ENCRYPTED_PACKAGE, mediaType: decodeAscii(mimetype), version: undefined, preferredViewMode: undefined }, plain.length)}>\n` +
				"  <manifest:encryption-data>\n" +
				`   <manifest:algorithm manifest:algorithm-name="${escapeAttribute(source?.algorithm ?? "")}" manifest:initialisation-vector="${encodeBase64(iv)}"/>\n` +
				start +
				key +
				"  </manifest:encryption-data>\n </manifest:file-entry>\n</manifest:manifest>\n"
			const sink = memorySink()

			await writeZip(
				{
					items: [
						{ kind: "data", name: "mimetype", bytes: mimetype, compress: false },
						{ kind: "data", name: ENCRYPTED_PACKAGE, bytes: gcmStream(iv, ciphertext), compress: false },
						{ kind: "data", name: MANIFEST_PATH, bytes: encodeUtf8(xml), compress: true }
					]
				},
				null,
				sink
			)

			return sink.bytes()
		}
	}
}

// An AES-GCM stream as a package holds it, the IV before the ciphertext: a large one in pieces, not copied.
function gcmStream(iv: Uint8Array, ciphertext: Uint8Array): PartBytes {
	const stream = BytePieces.of([iv, ciphertext])

	return ciphertext.length < GATHER ? stream.copy(0, stream.length) : stream
}

// The sealing of a package given a password it did not have: per entry, AES-256-CBC under a PBKDF2 key from the
// password's SHA-256 start key (ODF 1.3 Part 2 §4.8–§4.12, what every LibreOffice since 3.4 opens).
export function passwordOdfSealing(password: string): Promise<OdfSealing> {
	return entriesSealing(password, "aes-cbc")
}

function decodeAscii(bytes: Uint8Array): string {
	return String.fromCharCode(...bytes.subarray(0, 256)).trim()
}

async function entriesSealing(password: string, cipher: "aes-cbc" | "aes-gcm"): Promise<OdfSealing> {
	const subtle = platform().subtle
	const base = await subtle.importKey("raw", await digest("SHA-256", encodeUtf8(password)), "PBKDF2", false, ["deriveBits"])
	let derived: Promise<{ readonly salt: Uint8Array; readonly handle: CryptoKeyHandle }> | undefined
	// One key for the session, derived at the first save: every stream names the same salt, each its own IV.
	const keyed = (): Promise<{ readonly salt: Uint8Array; readonly handle: CryptoKeyHandle }> =>
		(derived ??= (async () => {
			const salt = random(16)
			const bits = new Uint8Array(
				await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-1", salt, iterations: SEAL_ITERATIONS }, base, 256)
			)

			return { salt, handle: await subtle.importKey("raw", bits, cipher === "aes-gcm" ? "AES-GCM" : "AES-CBC", false, ["encrypt"]) }
		})())

	return {
		layout: "entries",
		async seal(plain, options) {
			const { salt, handle } = await keyed()
			const archive = await ZipArchive.open(bytesSource(plain), { limits: OWN_PACKAGE_LIMITS })
			const manifestEntry = archive.get(MANIFEST_PATH)
			const manifest = manifestEntry === undefined ? undefined : await readManifest(archive, manifestEntry)
			const listed = new Map((manifest?.entries ?? []).map(entry => [entry.fullPath, entry]))
			const items: ZipPlanItem[] = []
			let body = ""

			for (const entry of archive.entries) {
				if (entry.name === MANIFEST_PATH) continue

				if (entry.name === "mimetype" || entry.name.startsWith("META-INF/") || DIRECTORY.test(entry.name)) {
					items.push({ kind: "copy", entry })

					continue
				}

				// Deflated content as the zip has it, else deflated here: a stream is deflated before it is encrypted.
				const deflated =
					entry.method === METHOD_DEFLATE
						? await readDeflated(archive, entry)
						: await deflateWith(options, await archive.read(entry))
				const listedEntry = listed.get(entry.name)
				let stream: PartBytes
				let iv: Uint8Array
				let encryptionData: string

				if (cipher === "aes-gcm") {
					// The tag authenticates the stream: no digest. The IV goes before the ciphertext (XML Encryption 1.1 §5.2.4).
					iv = random(GCM_IV)

					stream = gcmStream(iv, new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, tagLength: 128 }, handle, deflated)))
					encryptionData = "  <manifest:encryption-data>\n"
				} else {
					iv = random(16)
					stream = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv }, handle, deflated))
					encryptionData = `  <manifest:encryption-data manifest:checksum-type="${SHA256_CHECKSUM}" manifest:checksum="${encodeBase64(await digest("SHA-256", deflated.subarray(0, CHECKSUM_BYTES)))}">\n`
				}

				listed.delete(entry.name)
				items.push({ kind: "data", name: entry.name, bytes: stream, compress: false })
				body +=
					`${entryHead(listedEntry ?? { fullPath: entry.name, mediaType: "", version: undefined, preferredViewMode: undefined }, entry.uncompressedSize)}>\n` +
					encryptionData +
					`   <manifest:algorithm manifest:algorithm-name="${cipher === "aes-gcm" ? AES256_GCM : AES256_CBC}" manifest:initialisation-vector="${encodeBase64(iv)}"/>\n` +
					`   <manifest:start-key-generation manifest:start-key-generation-name="${SHA256_START}" manifest:key-size="32"/>\n` +
					`   <manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:key-size="32" manifest:iteration-count="${String(SEAL_ITERATIONS)}" manifest:salt="${encodeBase64(salt)}"/>\n` +
					"  </manifest:encryption-data>\n </manifest:file-entry>\n"
			}

			// Entries the manifest lists that are not streams (the root, directories) go first, as producers write them.
			let head = ""

			for (const entry of listed.values()) head += `${entryHead(entry)}/>\n`

			const xml = `${manifestHead(manifest?.version, false)}${head}${body}</manifest:manifest>\n`
			const mimetypeAt = items.findIndex(item => item.kind === "copy" && item.entry.name === "mimetype")
			const ordered =
				mimetypeAt <= 0 ? items : [items[mimetypeAt] as ZipPlanItem, ...items.filter((_, index) => index !== mimetypeAt)]
			const sink = memorySink()

			await writeZip(
				{ items: [...ordered, { kind: "data", name: MANIFEST_PATH, bytes: encodeUtf8(xml), compress: true }] },
				archive,
				sink
			)

			return sink.bytes()
		}
	}
}

async function readDeflated(archive: ZipArchive, entry: ZipEntry): Promise<Uint8Array> {
	const layout = await readEntryLayout(archive.source, entry)

	return archive.source.read(layout.dataOffset, entry.compressedSize)
}
