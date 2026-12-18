import { createDecipheriv } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { securityOfKey, standardSecurityKey } from "../core/pdfwrite/crypto"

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
