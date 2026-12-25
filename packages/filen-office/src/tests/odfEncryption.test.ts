import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { deflateSync } from "fflate"
import { describe, expect, it } from "vitest"
import { budget } from "./timing"
import { bytesSource, memorySink, PRESENTATION_ZIP_LIMITS, writeZip, ZipArchive, type ZipPlanItem } from "@filen/office/core/opc"
import { DocxEngine, type DocxEngineServices, type DocxEvent } from "@filen/office/dom/docx"
import type { FontExtents, TextMeasurer } from "@filen/office/core/text"
import { blowfishCfbDecrypt, blowfishEncryptBlock } from "../core/odf/blowfish"
import { checkOdfPassword, passwordOdfSealing, unlockOdfPackage } from "../core/odf/crypto"
import { isSealedOdfPackage, odfPasswordState, parseManifest } from "../core/odf/index"
import { openOdtAsDocx } from "../core/odt/index"
import { docxRtfServer, inThreadDocxRtf } from "../dom/docx/rtfWorker"
import { odtBytes } from "./odtFixtures"
import { editOdt, odtEditsOf, zipPartText } from "./odtWriteFixtures"
import { withZeroFilledEntry } from "./zeroFilledEntry"

// Password-encrypted ODF packages (ODF 1.3 Part 2 §4.8), as LibreOffice 25.8 writes them with the password "filen":
// ODF 1.4 Extended (the whole package as one AES-256-GCM stream under an Argon2id key), ODF 1.4 (each stream
// AES-256-CBC under PBKDF2 of a SHA-256 start key) and ODF 1.1 (each stream Blowfish CFB under PBKDF2 of SHA-1).

const FIXTURES = join(import.meta.dirname, "fixtures", "odt")
const PASSWORD = "filen"
const LAYOUTS = [
	{ name: "aes-gcm", integrity: "verified", layout: "package" },
	{ name: "aes-cbc", integrity: "unchecked", layout: "entries" },
	{ name: "blowfish", integrity: "unchecked", layout: "entries" }
] as const

function fixture(name: string): Uint8Array {
	return new Uint8Array(readFileSync(join(FIXTURES, `encrypted-${name}.odt`)))
}

async function unlocked(bytes: Uint8Array, password = PASSWORD) {
	const result = await unlockOdfPackage(bytesSource(bytes), password)

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result
}

async function manifestOf(bytes: Uint8Array) {
	const archive = await ZipArchive.open(bytesSource(bytes))
	const entry = archive.get("META-INF/manifest.xml")

	if (entry === undefined) throw new Error("no manifest")

	return parseManifest(await archive.read(entry))
}

// The package with its manifest's text changed by `edit`.
async function withManifest(bytes: Uint8Array, edit: (xml: string) => string): Promise<Uint8Array> {
	const archive = await ZipArchive.open(bytesSource(bytes))
	const items: ZipPlanItem[] = []

	for (const entry of archive.entries) {
		if (entry.name === "META-INF/manifest.xml") {
			const xml = new TextDecoder().decode(await archive.read(entry))

			items.push({ kind: "data", name: entry.name, bytes: new TextEncoder().encode(edit(xml)), compress: true })
		} else {
			items.push({ kind: "copy", entry })
		}
	}

	const sink = memorySink()

	await writeZip({ items }, archive, sink)

	return sink.bytes()
}

const measurer: TextMeasurer = {
	kerningControl: true,
	measure(_font, _kerning, texts, count, widths) {
		for (let i = 0; i < count; i++) widths[i] = (texts[i] ?? "").length * 8
	},
	fontExtents(): FontExtents {
		return { ascent: 13, descent: 3 }
	}
}

function services(): DocxEngineServices {
	return {
		fontHost: { addBytes: () => Promise.resolve(true), addLocal: () => Promise.resolve(false), remove: () => undefined },
		replayFonts: false,
		fontAssets: { read: () => Promise.resolve(new Uint8Array(4)) },
		measurer,
		yield: () => Promise.resolve(),
		sliceMs: Infinity,
		openOdt: openOdtAsDocx
	}
}

describe("Blowfish", () => {
	it("matches the published test vectors (ECB block and CFB-64)", () => {
		const hex = (value: string): Uint8Array => Uint8Array.from(value.match(/../gu) ?? [], byte => Number.parseInt(byte, 16))
		const toHex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("")

		expect(toHex(blowfishEncryptBlock(hex("0000000000000000"), hex("0000000000000000")))).toBe("4ef997456198dd78")
		expect(toHex(blowfishEncryptBlock(hex("ffffffffffffffff"), hex("ffffffffffffffff")))).toBe("51866fd5b85ecb8a")

		const plain = blowfishCfbDecrypt(
			hex("0123456789abcdeff0e1d2c3b4a59687"),
			hex("fedcba9876543210"),
			hex("e73214a2822139caf26ecf6d2eb9e76e3da3de04d1517200519d57a6c3")
		)

		expect(new TextDecoder().decode(plain)).toBe("7654321 Now is the time for \u0000")
	})
})

describe("password-encrypted ODF packages", () => {
	it("reads every key derivation parameter from the manifest", async () => {
		const gcm = (await manifestOf(fixture("aes-gcm"))).entries.find(entry => entry.fullPath === "encrypted-package")?.encryption

		expect(gcm).toMatchObject({
			algorithm: "http://www.w3.org/2009/xmlenc11#aes256-gcm",
			argon2: { iterations: 3, memory: 65536, lanes: 4 },
			keySize: 32,
			startKeySize: 32
		})

		const blowfish = (await manifestOf(fixture("blowfish"))).entries.find(entry => entry.fullPath === "content.xml")?.encryption

		expect(blowfish).toMatchObject({ algorithm: "Blowfish CFB", checksumType: "SHA1/1K", iterationCount: 100000 })
		expect(blowfish?.salt).toBeTypeOf("string")
	})

	it.each(LAYOUTS)("opens the $name package with its password and refuses another", async ({ name, integrity, layout }) => {
		const bytes = fixture(name)

		expect(await odfPasswordState(bytesSource(bytes))).toBe("password")

		const result = await unlocked(bytes)

		expect(result.integrity).toBe(integrity)
		expect(result.sealing.layout).toBe(layout)
		expect(await odfPasswordState(bytesSource(result.bytes))).toBe("plain")
		expect(await zipPartText(result.bytes)).toContain("Hello encrypted world.")
		expect(await unlockOdfPackage(bytesSource(bytes), "Filen")).toMatchObject({ ok: false, reason: "wrongPassword" })
	})

	it.each(LAYOUTS)("seals the $name package again: the same password opens it, nothing is left in the clear", async ({ name }) => {
		const opened = await unlocked(fixture(name))
		const sealed = await opened.sealing.seal(opened.bytes)
		const again = await unlocked(sealed)

		expect(await zipPartText(again.bytes)).toBe(await zipPartText(opened.bytes))
		expect(new TextDecoder("latin1").decode(sealed)).not.toContain("Hello encrypted")
		expect(await unlockOdfPackage(bytesSource(sealed), "other")).toMatchObject({ ok: false, reason: "wrongPassword" })

		// Each seal draws its own IVs.
		const second = await opened.sealing.seal(opened.bytes)

		expect(Buffer.from(second).equals(Buffer.from(sealed))).toBe(false)
	})

	it("keeps the whole-package layout and its key derivation; upgrades Blowfish to AES-256-CBC", async () => {
		const gcm = await unlocked(fixture("aes-gcm"))
		const gcmManifest = await manifestOf(await gcm.sealing.seal(gcm.bytes))

		expect(gcmManifest.entries.map(entry => entry.fullPath)).toEqual(["encrypted-package"])
		expect(gcmManifest.entries[0]?.encryption).toMatchObject({
			algorithm: "http://www.w3.org/2009/xmlenc11#aes256-gcm",
			argon2: { iterations: 3, memory: 65536, lanes: 4 }
		})

		const blowfish = await unlocked(fixture("blowfish"))
		const sealed = await manifestOf(await blowfish.sealing.seal(blowfish.bytes))
		const content = sealed.entries.find(entry => entry.fullPath === "content.xml")

		expect(content?.encryption).toMatchObject({
			algorithm: "http://www.w3.org/2001/04/xmlenc#aes256-cbc",
			startKeyGeneration: "http://www.w3.org/2000/09/xmldsig#sha256",
			checksumType: "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#sha256-1k"
		})
		expect(sealed.entries.find(entry => entry.fullPath === "/")?.encryption).toBeUndefined()
	})

	it("refuses OpenPGP keys and key derivation costs past its limits without asking for a password", async () => {
		const pgp = await withManifest(fixture("aes-cbc"), xml =>
			xml.replace("</manifest:manifest>", "<manifest:keyinfo/></manifest:manifest>")
		)

		expect(await odfPasswordState(bytesSource(pgp))).toBe("unreadable")
		expect(await unlockOdfPackage(bytesSource(pgp), PASSWORD)).toMatchObject({ ok: false, reason: "unsupported" })

		const costly = await withManifest(fixture("aes-gcm"), xml =>
			xml.replace('loext:argon2-memory="65536"', 'loext:argon2-memory="4194304"')
		)

		expect(await unlockOdfPackage(bytesSource(costly), PASSWORD)).toMatchObject({ ok: false, reason: "unsupported" })
	})

	it("refuses many streams that each derive a key at the cost limit, before deriving any", async () => {
		const source = fixture("aes-cbc")
		const archive = await ZipArchive.open(bytesSource(source))
		const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64")
		const items: ZipPlanItem[] = []
		let extra = ""

		for (let index = 0; index < 12; index++) {
			const name = `Pictures/${String(index)}.bin`

			items.push({ kind: "data", name, bytes: globalThis.crypto.getRandomValues(new Uint8Array(32)), compress: false })
			extra +=
				` <manifest:file-entry manifest:full-path="${name}" manifest:media-type="" manifest:size="32">\n` +
				"  <manifest:encryption-data>\n" +
				`   <manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc" manifest:initialisation-vector="${base64(globalThis.crypto.getRandomValues(new Uint8Array(16)))}"/>\n` +
				'   <manifest:start-key-generation manifest:start-key-generation-name="http://www.w3.org/2000/09/xmldsig#sha256" manifest:key-size="32"/>\n' +
				`   <manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:iteration-count="10000000" manifest:salt="${base64(globalThis.crypto.getRandomValues(new Uint8Array(16)))}" manifest:key-size="32"/>\n` +
				"  </manifest:encryption-data>\n" +
				" </manifest:file-entry>\n"
		}

		for (const entry of archive.entries) {
			if (entry.name === "META-INF/manifest.xml") {
				const xml = new TextDecoder()
					.decode(await archive.read(entry))
					.replace("</manifest:manifest>", `${extra}</manifest:manifest>`)

				items.push({ kind: "data", name: entry.name, bytes: new TextEncoder().encode(xml), compress: true })
			} else {
				items.push({ kind: "copy", entry })
			}
		}

		const sink = memorySink()

		await writeZip({ items }, archive, sink)

		const started = performance.now()

		expect(await unlockOdfPackage(bytesSource(sink.bytes()), PASSWORD)).toMatchObject({ ok: false, reason: "unsupported" })
		expect(performance.now() - started).toBeLessThan(1000)
	})

	it("reports a damaged stream once the password verified", async () => {
		const bytes = fixture("aes-cbc")
		const archive = await ZipArchive.open(bytesSource(bytes))
		const styles = archive.get("styles.xml")
		const content = archive.get("content.xml")

		if (styles === undefined || content === undefined) throw new Error("no streams")

		// The larger stream decrypts after the check: its last block flipped.
		const larger = styles.compressedSize > content.compressedSize ? styles : content
		const items: ZipPlanItem[] = []

		for (const entry of archive.entries) {
			if (entry === larger) {
				const data = (await archive.read(entry)).slice()

				data[data.length - 20] = (data[data.length - 20] ?? 0) ^ 0xff
				items.push({ kind: "data", name: entry.name, bytes: data, compress: false })
			} else {
				items.push({ kind: "copy", entry })
			}
		}

		const sink = memorySink()

		await writeZip({ items }, archive, sink)
		expect(await unlockOdfPackage(bytesSource(sink.bytes()), PASSWORD)).toMatchObject({ ok: false, reason: "damaged" })
	})

	it("reports only the whole-package layout as verified: per entry, streams are not bound to their names", async () => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes
		const all = await perEntryGcm(plain, () => true)
		const partly = await perEntryGcm(plain, name => name !== "styles.xml")

		expect(await unlocked(all)).toMatchObject({ integrity: "unchecked", sealing: { layout: "entries" } })
		expect(await unlocked(partly)).toMatchObject({ integrity: "unchecked" })
	})

	it("keeps each decrypted stream's deflate data in the plain package instead of deflating it again", async () => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes
		const source = await ZipArchive.open(bytesSource(plain))
		const opened = await ZipArchive.open(
			bytesSource(
				(
					await unlocked(
						await perEntryGcm(
							plain,
							() => true,
							name => name === "styles.xml"
						)
					)
				).bytes
			)
		)
		const entries = (name: string) => {
			const before = source.get(name)
			const after = opened.get(name)

			if (before === undefined || after === undefined) throw new Error(`no ${name}`)

			return { before, after }
		}

		for (const name of ["content.xml", "styles.xml"]) {
			const { before, after } = entries(name)

			expect(await opened.read(after)).toEqual(await source.read(before))
		}

		const content = entries("content.xml")

		// Byte for byte the stream that was encrypted: spliced in, not inflated and deflated again.
		expect(await opened.raw(content.after)).toEqual(deflateSync(await source.read(content.before)))
	})

	it("seals a per-entry AES-GCM source with AES-GCM again, and an AES-CBC or Blowfish one with AES-CBC", async () => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes
		const algorithms = async (bytes: Uint8Array): Promise<Set<string | undefined>> =>
			new Set(
				(await manifestOf(bytes)).entries.flatMap(entry => (entry.encryption === undefined ? [] : [entry.encryption.algorithm]))
			)

		for (const [source, algorithm] of [
			[await perEntryGcm(plain, () => true), "http://www.w3.org/2009/xmlenc11#aes256-gcm"],
			[await perEntryGcm(plain, name => name !== "styles.xml"), "http://www.w3.org/2009/xmlenc11#aes256-gcm"],
			[fixture("aes-cbc"), "http://www.w3.org/2001/04/xmlenc#aes256-cbc"],
			[fixture("blowfish"), "http://www.w3.org/2001/04/xmlenc#aes256-cbc"]
		] as const) {
			const opened = await unlocked(source)
			const sealed = await opened.sealing.seal(opened.bytes)

			expect(await algorithms(sealed)).toEqual(new Set([algorithm]))
			expect(await isSealedOdfPackage(sealed)).toBe(true)

			const reopened = await unlocked(sealed)

			expect(await zipPartText(reopened.bytes)).toBe(await zipPartText(opened.bytes))
			expect(await unlockOdfPackage(bytesSource(sealed), "wrong")).toMatchObject({ ok: false, reason: "wrongPassword" })
		}
	})

	it("seals small and large AES-GCM streams alike, per entry and as a whole package", async () => {
		const source = await ZipArchive.open(bytesSource((await unlocked(fixture("aes-cbc"))).bytes))
		const pictures = new Map([
			["Pictures/small.png", new Uint8Array(randomBytes(100_000))],
			["Pictures/large.png", new Uint8Array(randomBytes(1_500_000))]
		])
		const sink = memorySink()

		await writeZip(
			{
				items: [
					...source.entries.map((entry): ZipPlanItem => ({ kind: "copy", entry })),
					...[...pictures].map(([name, bytes]): ZipPlanItem => ({ kind: "data", name, bytes, compress: false }))
				]
			},
			source,
			sink
		)

		for (const sealed of [await perEntryGcm(sink.bytes(), () => true), fixture("aes-gcm")]) {
			const { sealing } = await unlocked(sealed)
			const reopened = await ZipArchive.open(bytesSource((await unlocked(await sealing.seal(sink.bytes()))).bytes))

			for (const [name, bytes] of pictures) {
				const entry = reopened.get(name)

				expect(entry !== undefined && Buffer.from(await reopened.read(entry)).equals(bytes)).toBe(true)
			}
		}
	})

	it.each(LAYOUTS)("checks the $name package's password without opening the package", async ({ name }) => {
		const bytes = fixture(name)

		expect(await checkOdfPassword(bytesSource(bytes), PASSWORD)).toEqual({ ok: true })
		expect(await checkOdfPassword(bytesSource(bytes), "wrong")).toMatchObject({ ok: false, reason: "wrongPassword" })
		expect(await checkOdfPassword(bytesSource(odtBytes({ body: "<text:p>Plain</text:p>" })), PASSWORD)).toMatchObject({
			ok: false,
			reason: "damaged"
		})
	})

	it("tells a sealed package from a plain one by its manifest", async () => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes

		for (const name of ["aes-gcm", "aes-cbc", "blowfish"]) expect(await isSealedOdfPackage(fixture(name))).toBe(true)

		expect(await isSealedOdfPackage(plain)).toBe(false)
		expect(await isSealedOdfPackage(await perEntryGcm(plain, name => name !== "styles.xml"))).toBe(false)
		expect(await isSealedOdfPackage(new Uint8Array([1, 2, 3]))).toBe(false)
	})
})

// A plain package encrypted per entry with AES-256-GCM (PBKDF2 of a SHA-256 start key): entries `encrypt` passes
// are encrypted (deflated first, except those `undeflated` passes), the others stored in the clear and listed
// without encryption data.
async function perEntryGcm(
	plain: Uint8Array,
	encrypt: (name: string) => boolean,
	undeflated: (name: string) => boolean = () => false
): Promise<Uint8Array> {
	const archive = await ZipArchive.open(bytesSource(plain))
	const subtle = globalThis.crypto.subtle
	const startKey = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(PASSWORD)))
	const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64")
	const items: ZipPlanItem[] = []
	let entries = ""

	for (const entry of archive.entries) {
		if (entry.name === "META-INF/manifest.xml") continue

		if (entry.name === "mimetype" || entry.name.endsWith("/") || !encrypt(entry.name)) {
			items.push({ kind: "copy", entry })

			if (entry.name !== "mimetype") entries += ` <manifest:file-entry manifest:full-path="${entry.name}" manifest:media-type=""/>\n`

			continue
		}

		const data = await archive.read(entry)
		const salt = globalThis.crypto.getRandomValues(new Uint8Array(16))
		const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
		const material = await subtle.importKey("raw", startKey, "PBKDF2", false, ["deriveBits"])
		const bits = await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-1", salt, iterations: 1 }, material, 256)
		const key = await subtle.importKey("raw", bits, "AES-GCM", false, ["encrypt"])
		const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, undeflated(entry.name) ? data : deflateSync(data)))

		items.push({ kind: "data", name: entry.name, bytes: sealed, compress: false })
		entries +=
			` <manifest:file-entry manifest:full-path="${entry.name}" manifest:media-type="text/xml" manifest:size="${String(data.length)}">\n` +
			"  <manifest:encryption-data>\n" +
			`   <manifest:algorithm manifest:algorithm-name="http://www.w3.org/2009/xmlenc11#aes256-gcm" manifest:initialisation-vector="${base64(iv)}"/>\n` +
			"   <manifest:start-key-generation manifest:start-key-generation-name='http://www.w3.org/2000/09/xmldsig#sha256' manifest:key-size='32'/>\n" +
			`   <manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:iteration-count="1" manifest:salt="${base64(salt)}" manifest:key-size="32"/>\n` +
			"  </manifest:encryption-data>\n" +
			" </manifest:file-entry>\n"
	}

	const manifest =
		"<?xml version='1.0' encoding='UTF-8'?>\n<manifest:manifest xmlns:manifest='urn:oasis:names:tc:opendocument:xmlns:manifest:1.0' manifest:version='1.3'>\n" +
		" <manifest:file-entry manifest:full-path='/' manifest:version='1.3' manifest:media-type='application/vnd.oasis.opendocument.text'/>\n" +
		entries +
		"</manifest:manifest>\n"

	items.push({ kind: "data", name: "META-INF/manifest.xml", bytes: new TextEncoder().encode(manifest), compress: true })

	const sink = memorySink()

	await writeZip({ items }, archive, sink)

	return sink.bytes()
}

interface WholeOptions {
	readonly cipher: "aes-256-cbc" | "aes-256-gcm" | "blowfish"
	// Blowfish's (AES-256's is its own).
	readonly keySize?: number
	// Encrypted as it is, not deflated first.
	readonly undeflated?: boolean
	// manifest:size of the stream; null leaves the attribute out.
	readonly size?: number | null
}

const CIPHER_NAMES = {
	"aes-256-cbc": "http://www.w3.org/2001/04/xmlenc#aes256-cbc",
	"aes-256-gcm": "http://www.w3.org/2009/xmlenc11#aes256-gcm",
	blowfish: "Blowfish CFB"
}

// `plain` encrypted as the one stream "encrypted-package" (PBKDF2 of a SHA-256 start key; checked by a digest except
// under AES-GCM).
async function wholePackage(plain: Uint8Array, options: WholeOptions): Promise<Uint8Array> {
	const { cipher, keySize = 32, undeflated = false, size = plain.length } = options
	const data = undeflated ? plain : deflateSync(plain)
	const salt = randomBytes(16)
	const iv = randomBytes(cipher === "blowfish" ? 8 : cipher === "aes-256-cbc" ? 16 : 12)
	const key = pbkdf2Sync(createHash("sha256").update(PASSWORD).digest(), salt, 1, keySize, "sha1")
	let stream: Uint8Array

	if (cipher === "aes-256-gcm") {
		const gcm = createCipheriv(cipher, key, iv)

		stream = Buffer.concat([iv, gcm.update(data), gcm.final(), gcm.getAuthTag()])
	} else if (cipher === "aes-256-cbc") {
		const cbc = createCipheriv(cipher, key, iv)

		stream = Buffer.concat([cbc.update(data), cbc.final()])
	} else {
		stream = blowfishCfbEncrypt(new Uint8Array(key), new Uint8Array(iv), data)
	}

	const checksum = createHash("sha256").update(data.subarray(0, 1024)).digest("base64")
	const manifest =
		'<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.4">' +
		`<manifest:file-entry manifest:full-path="encrypted-package" manifest:media-type="application/vnd.oasis.opendocument.text"${size === null ? "" : ` manifest:size="${String(size)}"`}>` +
		`<manifest:encryption-data${cipher === "aes-256-gcm" ? "" : ` manifest:checksum-type="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#sha256-1k" manifest:checksum="${checksum}"`}>` +
		`<manifest:algorithm manifest:algorithm-name="${CIPHER_NAMES[cipher]}" manifest:initialisation-vector="${iv.toString("base64")}"/>` +
		'<manifest:start-key-generation manifest:start-key-generation-name="http://www.w3.org/2000/09/xmldsig#sha256" manifest:key-size="32"/>' +
		`<manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:iteration-count="1" manifest:salt="${salt.toString("base64")}" manifest:key-size="${String(keySize)}"/>` +
		"</manifest:encryption-data></manifest:file-entry></manifest:manifest>"
	const sink = memorySink()

	await writeZip(
		{
			items: [
				{
					kind: "data",
					name: "mimetype",
					bytes: new TextEncoder().encode("application/vnd.oasis.opendocument.text"),
					compress: false
				},
				{ kind: "data", name: "encrypted-package", bytes: new Uint8Array(stream), compress: false },
				{ kind: "data", name: "META-INF/manifest.xml", bytes: new TextEncoder().encode(manifest), compress: true }
			]
		},
		null,
		sink
	)

	return sink.bytes()
}

function blowfishCfbEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(data.length)
	let register = iv

	for (let at = 0; at < data.length; at += 8) {
		const pad = blowfishEncryptBlock(key, register)
		const block = data.subarray(at, at + 8).map((byte, index) => byte ^ (pad[index] ?? 0))

		out.set(block, at)
		register = block
	}

	return out
}

describe("a whole package under another cipher than AES-GCM", () => {
	it.each([
		{ name: "AES-256-CBC", options: { cipher: "aes-256-cbc" } },
		{ name: "Blowfish", options: { cipher: "blowfish", keySize: 16 } },
		{ name: "Blowfish under a key no AES has", options: { cipher: "blowfish", keySize: 20 } }
	] as const)("$name: sealed per entry under the cipher its manifest names, the same password opens it", async ({ options }) => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes
		const opened = await unlocked(await wholePackage(plain, options))

		expect(Buffer.from(opened.bytes).equals(Buffer.from(plain))).toBe(true)
		expect(opened).toMatchObject({ integrity: "unchecked", sealing: { layout: "entries" } })

		const sealed = await opened.sealing.seal(opened.bytes)

		expect((await manifestOf(sealed)).entries.find(entry => entry.fullPath === "content.xml")?.encryption?.algorithm).toBe(
			"http://www.w3.org/2001/04/xmlenc#aes256-cbc"
		)
		expect(await zipPartText((await unlocked(sealed)).bytes)).toBe(await zipPartText(plain))
	})
})

describe("the size a manifest states of a whole package", () => {
	it("is only a hint: missing, too large or not a deflated stream's, the package opens in a buffer of its own", async () => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes

		for (const options of [
			{ size: plain.length },
			{ size: null },
			{ size: plain.length + 100 },
			// More than the stream can inflate to, and more than the limits allow.
			{ size: 3 * 1024 ** 3 },
			{ size: 2 ** 50 },
			{ undeflated: true }
		]) {
			const opened = await unlockOdfPackage(bytesSource(await wholePackage(plain, { cipher: "aes-256-gcm", ...options })), PASSWORD, {
				limits: PRESENTATION_ZIP_LIMITS
			})

			if (!opened.ok) throw new Error(opened.message)

			expect(Buffer.from(opened.bytes).equals(Buffer.from(plain))).toBe(true)
			expect(opened.bytes.buffer.byteLength - opened.bytes.length).toBeLessThanOrEqual(16)
		}
	})

	it("refuses a stream that inflates past it or past the limits, or is not whole", async () => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes
		const refusal = async (bytes: Uint8Array, limits = {}) => await unlockOdfPackage(bytesSource(bytes), PASSWORD, { limits })

		expect(await refusal(await wholePackage(plain, { cipher: "aes-256-gcm", size: plain.length - 1 }))).toMatchObject({ ok: false })
		expect(
			await refusal(await wholePackage(plain, { cipher: "aes-256-gcm" }), { maxEntryUncompressed: plain.length - 1 })
		).toMatchObject({ ok: false })
		// Not deflated, and not the size stated.
		expect(await refusal(await wholePackage(plain, { cipher: "aes-256-gcm", undeflated: true, size: plain.length + 1 }))).toMatchObject(
			{ ok: false }
		)
	})
})

describe("packages that inflate past the default zip limits", () => {
	const PAST_DEFAULT_MIB = 516

	it("seals a whole package again", async () => {
		const opened = await unlocked(fixture("aes-gcm"))
		const large = await withZeroFilledEntry(opened.bytes, "Pictures/large.bmp", PAST_DEFAULT_MIB)
		const sealed = await opened.sealing.seal(large)

		expect(await isSealedOdfPackage(sealed)).toBe(true)
		expect(Buffer.from((await unlocked(sealed)).bytes).equals(Buffer.from(large))).toBe(true)
	})

	it("seals per entry, and the caller's limits open it", { timeout: budget(60_000) }, async () => {
		const plain = (await unlocked(fixture("aes-cbc"))).bytes
		const large = await withZeroFilledEntry(plain, "Pictures/large.bmp", PAST_DEFAULT_MIB)
		const sealed = await (await passwordOdfSealing(PASSWORD)).seal(large)

		expect(await isSealedOdfPackage(sealed)).toBe(true)

		const reopened = await unlockOdfPackage(bytesSource(sealed), PASSWORD, { limits: PRESENTATION_ZIP_LIMITS })

		if (!reopened.ok) throw new Error(reopened.message)

		const archive = await ZipArchive.open(bytesSource(reopened.bytes), { limits: PRESENTATION_ZIP_LIMITS })

		expect(archive.get("Pictures/large.bmp")?.uncompressedSize).toBe(PAST_DEFAULT_MIB * 1024 * 1024)
	})

	it("asks for the password of a sealed one under the caller's limits", async () => {
		// Its largest encrypted stream, as the directory declares it.
		const sealed = await withZeroFilledEntry(fixture("aes-cbc"), "content.xml", PAST_DEFAULT_MIB)

		expect(await odfPasswordState(bytesSource(sealed), PRESENTATION_ZIP_LIMITS)).toBe("password")
		expect(await odfPasswordState(bytesSource(sealed))).toBe("plain")
		expect(await isSealedOdfPackage(sealed)).toBe(true)
	})
})

describe("a manifest over the size read", () => {
	it("is not inflated: the package is not opened, unlocked, sealed or taken as sealed", async () => {
		const pad = (xml: string): string => `${xml}${" ".repeat(33 * 1024 * 1024)}`
		const sealed = await withManifest(fixture("aes-cbc"), pad)

		expect(await odfPasswordState(bytesSource(sealed))).toBe("plain")
		expect(await isSealedOdfPackage(sealed)).toBe(false)
		expect(await unlockOdfPackage(bytesSource(sealed), PASSWORD)).toMatchObject({ ok: false, reason: "damaged" })

		const opened = await unlocked(fixture("aes-cbc"))

		await expect(opened.sealing.seal(await withManifest(opened.bytes, pad))).rejects.toMatchObject({ reason: "tooLarge" })
	})
})

describe("password-encrypted ODT documents held where the engine runs", () => {
	// About 2.9 s alone (key derivation for each open and save), over the default 5 s under the full suite's load.
	it("asks for the password, refuses a wrong one, and seals each save again", { timeout: budget(20_000) }, async () => {
		const bytes = fixture("aes-gcm")
		const server = docxRtfServer()

		expect(await server.open(1, bytes, "odt")).toEqual({ ok: false, notRtf: true, lock: "needsPassword" })
		expect(await server.open(2, bytes, "odt", "wrong")).toEqual({ ok: false, notRtf: true, lock: "wrongPassword" })
		expect(await server.open(3, bytes, "odt", PASSWORD)).toMatchObject({ ok: true, integrity: "verified" })
		expect(await server.checkPassword(3, 1, "wrong")).toBe("wrong")
		expect(await server.checkPassword(3, 2, PASSWORD)).toBe("accepted")
		expect(await server.checkPassword(9, 3, PASSWORD)).toBe("failed")

		// An abort ends the key derivation (Argon2id here) rather than its wait alone.
		const checking = server.checkPassword(3, 4, PASSWORD)

		server.abort(3, 4)
		expect(await checking).toBe("aborted")
		expect(await server.checkPassword(3, 5, PASSWORD, { aborted: true })).toBe("aborted")

		// An untouched save is the file itself.
		expect(await server.write(3, { parts: [], removed: [] })).toMatchObject({ ok: true, bytes })

		const editing = await editOdt((await unlocked(bytes)).bytes, { prove: false })

		editing.session.dispatch(editing.session.state.tr.insertText("Sealed ", 1))

		const edits = await odtEditsOf(editing)
		const written = await server.write(3, { parts: [...edits.parts], removed: [] })

		if (!written.ok) throw new Error(written.message)

		expect(await odfPasswordState(bytesSource(written.bytes))).toBe("password")
		expect(await zipPartText((await unlocked(written.bytes)).bytes)).toContain("Sealed Hello encrypted world.")
		server.close(3)
	})

	it("shows a document whose decrypted package has a picture with a damaged local header", { timeout: budget(20_000) }, async () => {
		const name = "Pictures/a.png"
		const plain = odtBytes({ body: "<text:p>text</text:p>", extra: [{ name, data: Uint8Array.of(1, 2, 3) }] })
		const entry = (await ZipArchive.open(bytesSource(plain))).get(name)

		if (entry === undefined) throw new Error(`no ${name}`)

		// The first byte of the name, after the header's 30 fixed ones.
		plain[entry.localHeaderOffset + 30] = 0x51

		const server = docxRtfServer()
		const sealed = await (await unlocked(fixture("aes-gcm"))).sealing.seal(plain)

		expect(await server.open(1, sealed, "odt", PASSWORD)).toMatchObject({ ok: true, integrity: "verified" })
		server.close(1)
	})

	it("opens in-thread with its password, and plain files ignore one", async () => {
		const rtf = inThreadDocxRtf(() => services(), "odt")
		const locked = await rtf.open(fixture("blowfish"))

		expect(locked).toEqual({ kind: "notRtf", lock: "needsPassword" })

		const opened = await rtf.open(fixture("blowfish"), { password: PASSWORD })

		if (opened.kind !== "opened") throw new Error(opened.kind)

		expect(opened.document.integrity).toBe("unchecked")
		expect(await opened.document.checkPassword?.("wrong")).toBe("wrong")
		expect(await opened.document.checkPassword?.(PASSWORD)).toBe("accepted")
		opened.document.release()

		const plain = await rtf.open(odtBytes({ body: "<text:p>Plain</text:p>" }), { password: PASSWORD })

		if (plain.kind !== "opened") throw new Error(plain.kind)

		expect(plain.document.integrity).toBeUndefined()
		expect(plain.document.checkPassword).toBeUndefined()
		plain.document.release()
	})

	it("asks no password for an encryption no password opens here", async () => {
		const pgp = await withManifest(fixture("aes-cbc"), xml =>
			xml.replace("</manifest:manifest>", "<manifest:keyinfo/></manifest:manifest>")
		)

		expect(await docxRtfServer().open(1, pgp, "odt")).toEqual({ ok: false, notRtf: true, lock: "unsupported" })
		expect(await inThreadDocxRtf(() => services(), "odt").open(pgp)).toEqual({ kind: "notRtf", lock: "unsupported" })
	})

	it("tells the engine's host a password opens it", async () => {
		const events: DocxEvent[] = []

		await new DocxEngine(bytesSource(fixture("aes-cbc")), services(), event => events.push(event), { format: "odt" }).run()

		expect(events.find(event => event.type === "error")).toMatchObject({ reason: "needsPassword" })
	})
})
