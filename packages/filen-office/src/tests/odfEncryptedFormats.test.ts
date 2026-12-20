import { createHash, pbkdf2Sync, randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { deflateSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource, memorySink, writeZip, ZipArchive, type ZipPlanItem } from "@filen/office/core/opc"
import { blowfishEncryptBlock } from "../core/odf/blowfish"
import { checkOdfPassword, unlockOdfPackage } from "../core/odf/crypto"
import { isSealedOdfPackage, odfPasswordState } from "../core/odf/index"
import { openOdp } from "../core/odp/read/document"
import { openOds } from "../core/ods/open"
import { inThreadSheetHost } from "../dom/sheet/host"
import { CORPUS_DIR } from "./corpusDir"
import { ENCRYPTED_ODP, ENCRYPTED_ODP_PASSWORD } from "./fixtures/presentation/protected"
import { odsBytes, odsDocument, shownRows, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { budget } from "./timing"

// ODF package encryption (ODF 1.3 Part 2 §4.8) belongs to the package, not the format: the package-level unlock and
// seal over presentation packages (the presentation opener's own handling is presentationPassword.test.ts), and the
// spreadsheet reader and session opening an encrypted package through its password and saving it sealed again.

const ODT_FIXTURES = join(import.meta.dirname, "fixtures", "odt")
const ODT_PASSWORD = "filen"
const BLOWFISH_ITERATIONS = 1024
const ODS_CORPUS = join(CORPUS_DIR, "ods")
// LibreOffice's own test files, saved with the password "test": AES-256-CBC, and OpenOffice.org's Blowfish CFB.
const ODS_CORPUS_FILES = ["lo__password.ods", "lo__passwordOld.ods"].filter(name => existsSync(join(ODS_CORPUS, name)))

async function unlocked(bytes: Uint8Array, password: string) {
	const result = await unlockOdfPackage(bytesSource(bytes), password)

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result
}

describe("password-protected presentations (ODP)", () => {
	const bytes = new Uint8Array(readFileSync(ENCRYPTED_ODP))

	it("asks for a password, refuses a wrong one, and opens the deck with the right one", async () => {
		expect(await odfPasswordState(bytesSource(bytes))).toBe("password")
		expect(await isSealedOdfPackage(bytes)).toBe(true)
		expect(await unlockOdfPackage(bytesSource(bytes), "wrong")).toMatchObject({ ok: false, reason: "wrongPassword" })
		expect(await checkOdfPassword(bytesSource(bytes), ENCRYPTED_ODP_PASSWORD)).toEqual({ ok: true })

		const plain = await unlocked(bytes, ENCRYPTED_ODP_PASSWORD)

		expect(plain.sealing.layout).toBe("entries")
		expect(await odfPasswordState(bytesSource(plain.bytes))).toBe("plain")

		const opened = await openOdp(bytesSource(plain.bytes))

		if (opened.kind === "refused") throw new Error(opened.reason)

		expect(opened.deck.format).toBe("odp")
		expect(opened.deck.slides).toHaveLength(1)
	})

	it("seals the opened deck again under the same password", async () => {
		const plain = await unlocked(bytes, ENCRYPTED_ODP_PASSWORD)
		const sealed = await plain.sealing.seal(plain.bytes)

		expect(await isSealedOdfPackage(sealed)).toBe(true)
		expect(await unlockOdfPackage(bytesSource(sealed), "wrong")).toMatchObject({ ok: false, reason: "wrongPassword" })

		const reopened = await openOdp(bytesSource((await unlocked(sealed, ENCRYPTED_ODP_PASSWORD)).bytes))

		expect(reopened.kind).toBe("opened")
	})
})

// A workbook with one string cell.
function plainWorkbook(): Uint8Array {
	return odsBytes({
		body: table(
			"Sheet1",
			'<table:table-row><table:table-cell office:value-type="string"><text:p>Secret</text:p></table:table-cell></table:table-row>'
		)
	})
}

// The cells of the workbook `sealed` holds, opened by the reader with `password`.
async function sealedRows(sealed: Uint8Array, password: string): Promise<string[][]> {
	const opened = await openOds(bytesSource(sealed), { password })

	if (!opened.ok) throw new Error(`${opened.reason}: ${opened.message}`)

	return shownRows(odsDocument(opened), 0)
}

// ODF 1.1 per-entry encryption as OpenOffice.org wrote it: each stream deflated, then Blowfish CFB-64 under a
// 16-byte PBKDF2-HMAC-SHA1 key of the password's SHA-1, checked by the SHA-1 of its first 1024 deflated bytes.
async function blowfishSealed(plain: Uint8Array, password: string): Promise<Uint8Array> {
	const archive = await ZipArchive.open(bytesSource(plain))
	const startKey = createHash("sha1").update(password, "utf8").digest()
	const items: ZipPlanItem[] = []
	let entries = ""

	for (const entry of archive.entries) {
		if (entry.name === "mimetype" || entry.name.startsWith("META-INF/")) {
			if (entry.name === "mimetype") items.push({ kind: "copy", entry })

			continue
		}

		const data = await archive.read(entry)
		const deflated = deflateSync(data)
		const salt = randomBytes(16)
		const iv = randomBytes(8)
		const key = new Uint8Array(pbkdf2Sync(startKey, salt, BLOWFISH_ITERATIONS, 16, "sha1"))
		const checksum = createHash("sha1").update(deflated.subarray(0, 1024)).digest("base64")

		items.push({ kind: "data", name: entry.name, bytes: blowfishCfbEncrypt(key, new Uint8Array(iv), deflated), compress: false })
		entries +=
			`<manifest:file-entry manifest:full-path="${entry.name}" manifest:media-type="text/xml" manifest:size="${String(data.length)}">` +
			`<manifest:encryption-data manifest:checksum-type="SHA1/1K" manifest:checksum="${checksum}">` +
			`<manifest:algorithm manifest:algorithm-name="Blowfish CFB" manifest:initialisation-vector="${iv.toString("base64")}"/>` +
			`<manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:iteration-count="${String(BLOWFISH_ITERATIONS)}" manifest:salt="${salt.toString("base64")}"/>` +
			"</manifest:encryption-data></manifest:file-entry>"
	}

	const manifest =
		'<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">' +
		'<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>' +
		`${entries}</manifest:manifest>`

	items.push({ kind: "data", name: "META-INF/manifest.xml", bytes: new TextEncoder().encode(manifest), compress: true })

	const sink = memorySink()

	await writeZip({ items }, archive, sink)

	return sink.bytes()
}

// CFB-64: each ciphertext byte is the plaintext byte XOR the encrypted previous ciphertext block (the IV first).
function blowfishCfbEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(data.length)
	let register = iv

	for (let at = 0; at < data.length; at += 8) {
		const stream = blowfishEncryptBlock(key, register)
		const end = Math.min(at + 8, data.length)

		for (let i = at; i < end; i++) out[i] = (data[i] ?? 0) ^ (stream[i - at] ?? 0)

		register = out.slice(at, at + 8)
	}

	return out
}

describe("password-protected spreadsheets (ODS)", () => {
	// The sealings LibreOffice's own files carry: per entry AES-256-CBC (ODF 1.2 and later), and the whole package as
	// one AES-256-GCM stream (ODF 1.4 Extended). A save keeps the source's sealing, whatever the format. The GCM
	// package derives its key through LibreOffice's Argon2id costs (64 MiB, 3 passes) once per unlock: seconds in all.
	it.each(["aes-cbc", "aes-gcm"] as const)(
		"opens a workbook sealed %s with its password, and refuses another",
		{ timeout: budget(30_000) },
		async cipher => {
			const { sealing } = await unlocked(new Uint8Array(readFileSync(join(ODT_FIXTURES, `encrypted-${cipher}.odt`))), ODT_PASSWORD)
			const sealed = await sealing.seal(plainWorkbook())

			expect(await odfPasswordState(bytesSource(sealed))).toBe("password")
			expect(await isSealedOdfPackage(sealed)).toBe(true)
			expect(await unlockOdfPackage(bytesSource(sealed), "wrong")).toMatchObject({ ok: false, reason: "wrongPassword" })
			expect(await checkOdfPassword(bytesSource(sealed), ODT_PASSWORD)).toEqual({ ok: true })
			expect(await openOds(bytesSource(sealed))).toMatchObject({ ok: false, reason: "password" })
			expect(await openOds(bytesSource(sealed), { password: "wrong" })).toMatchObject({ ok: false, reason: "wrongPassword" })
			expect(await sealedRows(sealed, ODT_PASSWORD)).toEqual([["Secret"]])
		}
	)

	it("reads an OpenOffice.org Blowfish workbook through its password, and seals it again as AES-256-CBC", async () => {
		const sealed = await blowfishSealed(plainWorkbook(), "test")

		expect(await odfPasswordState(bytesSource(sealed))).toBe("password")
		expect(await unlockOdfPackage(bytesSource(sealed), "wrong")).toMatchObject({ ok: false, reason: "wrongPassword" })

		const plain = await unlocked(sealed, "test")

		expect(plain.sealing.layout).toBe("entries")
		expect(await sealedRows(sealed, "test")).toEqual([["Secret"]])

		const resealed = await plain.sealing.seal(plain.bytes)
		const archive = await ZipArchive.open(bytesSource(resealed))
		const manifestEntry = archive.get("META-INF/manifest.xml")

		if (manifestEntry === undefined) throw new Error("no manifest")

		const manifest = new TextDecoder().decode(await archive.read(manifestEntry))

		expect(manifest).toContain("aes256-cbc")
		expect(manifest).not.toContain("Blowfish")
		expect(await sealedRows(resealed, "test")).toEqual([["Secret"]])
	})

	// LibreOffice's own files, where the local corpus holds them; the committed cases above cover each cipher.
	it.skipIf(ODS_CORPUS_FILES.length === 0)("reads LibreOffice's password-protected workbooks through their password", async () => {
		for (const name of ODS_CORPUS_FILES) {
			const bytes = new Uint8Array(readFileSync(join(ODS_CORPUS, name)))

			expect(await odfPasswordState(bytesSource(bytes))).toBe("password")
			expect(await openOds(bytesSource(bytes)), name).toMatchObject({ ok: false, reason: "password" })
			expect((await openOds(bytesSource(bytes), { password: "test" })).ok, name).toBe(true)
		}
	})

	// The session: asked for the password, a wrong one refused, its saves sealed again under the password (an unedited
	// save the file as read), for an AES-256-CBC workbook and an OpenOffice.org Blowfish one alike.
	it.each(["aes-cbc", "blowfish"] as const)("opens a %s workbook's session with its password and saves it sealed", async cipher => {
		const sealed =
			cipher === "blowfish"
				? await blowfishSealed(plainWorkbook(), "test")
				: await (
						await unlocked(new Uint8Array(readFileSync(join(ODT_FIXTURES, "encrypted-aes-cbc.odt"))), ODT_PASSWORD)
					).sealing.seal(plainWorkbook())
		const password = cipher === "blowfish" ? "test" : ODT_PASSWORD
		const host = inThreadSheetHost()
		const result = await host.open(sealed, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "needsPassword") throw new Error(result.kind)

		expect(result.locked.scheme).toBe("odf")
		expect(await result.locked.unlock("wrong")).toEqual({ ok: false, reason: "wrongPassword" })

		const opened = await result.locked.unlock(password)

		if (!opened.ok) throw new Error(opened.reason)

		expect(opened.info.encrypted).toBe("unchecked")

		const untouched = await opened.session.save()

		if (!untouched.ok) throw new Error(untouched.message)

		expect(untouched.bytes).toEqual(sealed)
		expect(
			(
				await opened.session.command({
					type: "cells.set",
					sheet: 0,
					cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["Edited"] }
				})
			).ok
		).toBe(true)

		const saved = await opened.session.save()

		if (!saved.ok) throw new Error(saved.message)

		expect(await isSealedOdfPackage(saved.bytes)).toBe(true)
		expect(await openOds(bytesSource(saved.bytes))).toMatchObject({ ok: false, reason: "password" })
		expect(await sealedRows(saved.bytes, password)).toEqual([["Edited"]])
		opened.session.close()
		host.dispose()
	})
})
