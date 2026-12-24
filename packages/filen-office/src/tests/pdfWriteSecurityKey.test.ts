import { createDecipheriv } from "node:crypto"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	hash2B,
	pdfProtectionRefusal,
	permissionFlags,
	preparePassword,
	securityOfKey,
	standardSecurityKey,
	type PdfSecurityKey
} from "../core/pdfwrite/crypto"
import { PdfWriteError } from "../core/pdfwrite"
import { buildSyntheticPdf } from "./pdfWriteFixtures"

afterEach(() => {
	vi.restoreAllMocks()
})

function decrypt(fileKey: Uint8Array, sealed: Uint8Array): Uint8Array {
	const decipher = createDecipheriv("aes-256-cbc", fileKey, sealed.subarray(0, 16))

	return new Uint8Array(Buffer.concat([decipher.update(sealed.subarray(16)), decipher.final()]))
}

describe("PDF security handler", () => {
	it("imports the file key once for every string and stream it encrypts, each with a fresh IV", async () => {
		const key = await standardSecurityKey("pässwörd")
		const importKey = vi.spyOn(globalThis.crypto.subtle, "importKey")
		const handler = securityOfKey(key)
		const inputs = Array.from({ length: 8 }, (_, k) => new Uint8Array(k * 7 + 1).fill(k))
		const sealed = await Promise.all(inputs.map(input => handler.encrypt(input)))

		sealed.push(await handler.encrypt(new Uint8Array(0)))

		expect(importKey).toHaveBeenCalledTimes(1)
		expect(new Set(sealed.map(bytes => Buffer.from(bytes.subarray(0, 16)).toString("hex"))).size).toBe(sealed.length)

		inputs.forEach((input, k) => expect(decrypt(key.fileKey, sealed[k] ?? new Uint8Array())).toEqual(input))
		expect(decrypt(key.fileKey, sealed[8] ?? new Uint8Array())).toEqual(new Uint8Array(0))
	})
})

function permsOf(key: PdfSecurityKey): number {
	const decipher = createDecipheriv("aes-256-ecb", key.fileKey, null).setAutoPadding(false)
	const block = Buffer.concat([decipher.update(key.dictionary.Perms), decipher.final()])

	expect(block.subarray(9, 12).toString("latin1")).toBe("adb")

	return block.readInt32LE(0)
}

async function passwordOpens(key: PdfSecurityKey, password: string, entry: "U" | "O"): Promise<boolean> {
	const value = key.dictionary[entry]
	const extra = entry === "O" ? key.dictionary.U : new Uint8Array(0)
	const hash = await hash2B(preparePassword(password), value.subarray(32, 40), extra)

	return Buffer.from(hash).equals(Buffer.from(value.subarray(0, 32)))
}

async function open(bytes: Uint8Array, password?: string): Promise<pdfjs.PDFDocumentProxy> {
	return pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, ...(password === undefined ? {} : { password }) }).promise
}

describe("PDF permissions and passwords", () => {
	it("grants every permission by default and clears the Table 22 bits of each restriction", () => {
		expect(permissionFlags()).toBe(-4)
		expect(permissionFlags({ print: "none" }) & 0b1000_0000_0100).toBe(0)
		expect(permissionFlags({ print: "low" }) & (1 << 2)).not.toBe(0)
		expect(permissionFlags({ print: "low" }) & (1 << 11)).toBe(0)
		expect(permissionFlags({ modify: false }) & (1 << 3)).toBe(0)
		expect(permissionFlags({ copy: false }) & (1 << 4)).toBe(0)
		expect(permissionFlags({ annotate: false }) & (1 << 5)).toBe(0)
		// Bit 6 grants form filling too: bit 9 alone restricts nothing while annotating is allowed.
		expect(permissionFlags({ fillForms: false })).toBe(-4)
		expect(permissionFlags({ annotate: false, fillForms: false }) & (1 << 8)).toBe(0)
		expect(permissionFlags({ annotate: false }) & (1 << 8)).not.toBe(0)
		expect(permissionFlags({ assemble: false }) & (1 << 10)).toBe(0)

		const none = permissionFlags({ print: "none", modify: false, copy: false, annotate: false, fillForms: false, assemble: false })

		// Only reserved bits 7-8, 13-32 and the deprecated accessibility bit 10 stay set.
		expect(none >>> 0).toBe(0xfffff2c0)
	})

	it("seals distinct user and owner passwords with the permissions in /P and the encrypted Perms block", async () => {
		const key = await standardSecurityKey({ userPassword: "open", ownerPassword: "owner", permissions: { print: "none", copy: false } })
		const P = permissionFlags({ print: "none", copy: false })

		expect(key.dictionary.P).toBe(P)
		expect(permsOf(key)).toBe(P)
		expect(await passwordOpens(key, "open", "U")).toBe(true)
		expect(await passwordOpens(key, "owner", "U")).toBe(false)
		expect(await passwordOpens(key, "owner", "O")).toBe(true)
		expect(await passwordOpens(key, "open", "O")).toBe(false)
	})

	it("keeps one password as both user and owner password with every permission", async () => {
		const key = await standardSecurityKey("same")

		expect(key.dictionary.P).toBe(-4)
		expect(permsOf(key)).toBe(-4)
		expect(await passwordOpens(key, "same", "U")).toBe(true)
		expect(await passwordOpens(key, "same", "O")).toBe(true)
	})

	it("makes the owner password unknowable when permissions are restricted without one", async () => {
		const key = await standardSecurityKey({ userPassword: "open", permissions: { modify: false } })

		expect(await passwordOpens(key, "open", "U")).toBe(true)
		expect(await passwordOpens(key, "open", "O")).toBe(false)
		expect(await passwordOpens(key, "", "O")).toBe(false)
	})

	it("wipes the prepared passwords when the random source fails", async () => {
		const fill = Uint8Array.prototype.fill
		const wiped: string[] = []

		vi.spyOn(Uint8Array.prototype, "fill").mockImplementation(function (this: Uint8Array, ...args: Parameters<Uint8Array["fill"]>) {
			if (args[0] === 0) wiped.push(new TextDecoder().decode(this))

			return fill.apply(this, args)
		})

		const failing = (): Uint8Array => {
			throw new Error("no randomness")
		}

		await expect(standardSecurityKey({ userPassword: "open", permissions: { copy: false } }, failing)).rejects.toThrow("no randomness")
		expect(wiped).toContain("open")
	})

	it("refuses restrictions an owner password equal to the user password, or empty, would lift", async () => {
		// Its own reason: a configuration refusal, not a password SASLprep prohibits.
		const refused = expect.objectContaining({ reason: "protection" })
		// Readers compare the first 127 bytes only: these differ past them.
		const cut = { userPassword: `${"я".repeat(64)}a`, ownerPassword: `${"я".repeat(64)}b`, permissions: { copy: false } }

		await expect(standardSecurityKey(cut)).rejects.toEqual(refused)
		expect(pdfProtectionRefusal(cut)).toBe("protection")

		await expect(standardSecurityKey({ userPassword: "x", ownerPassword: "x", permissions: { copy: false } })).rejects.toBeInstanceOf(
			PdfWriteError
		)

		await expect(standardSecurityKey({ userPassword: "x", ownerPassword: "x", permissions: { copy: false } })).rejects.toMatchObject(
			refused
		)
		await expect(standardSecurityKey({ userPassword: "x", ownerPassword: "", permissions: { copy: false } })).rejects.toMatchObject(
			refused
		)
		// Equal after SASLprep (U+00A0 maps to a space) is equal.
		await expect(
			standardSecurityKey({ userPassword: "a b", ownerPassword: "a b", permissions: { copy: false } })
		).rejects.toMatchObject(refused)
		// A password SASLprep prohibits keeps the "password" reason.
		await expect(standardSecurityKey({ userPassword: "a\u0007b" })).rejects.toMatchObject({ reason: "password" })
		// So does a prohibited owner password, restricted or not, and a prohibited user password beside a valid owner one.
		await expect(
			standardSecurityKey({ userPassword: "open", ownerPassword: "a\u0007b", permissions: { copy: false } })
		).rejects.toMatchObject({ reason: "password" })
		await expect(standardSecurityKey({ userPassword: "open", ownerPassword: "a\u0007b" })).rejects.toMatchObject({ reason: "password" })
		await expect(standardSecurityKey({ userPassword: "a\u0007b", ownerPassword: "owner" })).rejects.toMatchObject({
			reason: "password"
		})
		// Unrestricted, the same password for both is the plain one-password case.
		await expect(standardSecurityKey({ userPassword: "x", ownerPassword: "x" })).resolves.toBeDefined()
	})

	it("tells without hashing what the security handler would refuse", () => {
		expect(pdfProtectionRefusal("open")).toBeUndefined()
		expect(pdfProtectionRefusal("a\u0007b")).toBe("password")
		expect(pdfProtectionRefusal({ userPassword: "open", ownerPassword: "a\u0007b" })).toBe("password")
		expect(pdfProtectionRefusal({ userPassword: "x", ownerPassword: "x", permissions: { copy: false } })).toBe("protection")
		expect(pdfProtectionRefusal({ userPassword: "x", ownerPassword: "", permissions: { copy: false } })).toBe("protection")
		expect(pdfProtectionRefusal({ userPassword: "a b", ownerPassword: "a\u00a0b", permissions: { copy: false } })).toBe("protection")
		// A random owner password, and an unrestricted equal one, are taken.
		expect(pdfProtectionRefusal({ userPassword: "x", permissions: { copy: false } })).toBeUndefined()
		expect(pdfProtectionRefusal({ userPassword: "x", ownerPassword: "x" })).toBeUndefined()
	})

	it("seals an empty owner password without restrictions as the user password, so no password opens the file", async () => {
		const key = await standardSecurityKey({ userPassword: "secret", ownerPassword: "" })

		expect(key.dictionary.P).toBe(-4)
		expect(await passwordOpens(key, "", "O")).toBe(false)
		expect(await passwordOpens(key, "", "U")).toBe(false)
		expect(await passwordOpens(key, "secret", "O")).toBe(true)
		expect(await passwordOpens(key, "secret", "U")).toBe(true)
	})

	it("keeps an empty owner and user password unrestricted as a file that opens without one", async () => {
		const key = await standardSecurityKey({ userPassword: "", ownerPassword: "" })

		expect(await passwordOpens(key, "", "U")).toBe(true)
		expect(await passwordOpens(key, "", "O")).toBe(true)
	})

	it("writes a PDF that opens without a password yet keeps its restrictions, and the owner password opens it too", async () => {
		const { bytes } = await buildSyntheticPdf({
			pages: 1,
			deterministic: false,
			password: { userPassword: "", ownerPassword: "owner pässwörd", permissions: { print: "low", copy: false, modify: false } }
		})
		const doc = await open(bytes)
		const permissions = await doc.getPermissions()

		expect(permissions).not.toBeNull()
		expect(permissions).toContain(pdfjs.PermissionFlag.PRINT)
		expect(permissions).not.toContain(pdfjs.PermissionFlag.PRINT_HIGH_QUALITY)
		expect(permissions).not.toContain(pdfjs.PermissionFlag.COPY)
		expect(permissions).not.toContain(pdfjs.PermissionFlag.MODIFY_CONTENTS)
		expect(permissions).toContain(pdfjs.PermissionFlag.MODIFY_ANNOTATIONS)

		const owner = await open(bytes, "owner pässwörd")

		expect(owner.numPages).toBe(1)
	})

	it("needs the open password when one is set alongside a permissions password", async () => {
		const { bytes } = await buildSyntheticPdf({
			pages: 1,
			deterministic: false,
			password: { userPassword: "open", ownerPassword: "owner", permissions: { assemble: false } }
		})

		await expect(open(bytes)).rejects.toMatchObject({ name: "PasswordException" })
		await expect(open(bytes, "wrong")).rejects.toMatchObject({ name: "PasswordException" })

		for (const password of ["open", "owner"]) {
			const doc = await open(bytes, password)

			expect(doc.numPages).toBe(1)
		}
	})
})
