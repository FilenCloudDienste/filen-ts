import { describe, expect, it } from "vitest"
import { hasAcceptedAvatarDimensions, validateAvatarFile, AVATAR_MAX_BYTES } from "@/features/settings/components/account/avatarCard.logic"
import { jpegHeader, pngHeader } from "@/tests/imageHeaders"

describe("validateAvatarFile", () => {
	it("accepts a JPEG under the size cap", () => {
		expect(validateAvatarFile({ type: "image/jpeg", size: 1024 })).toEqual({ status: "ok" })
	})

	it("accepts a PNG under the size cap", () => {
		expect(validateAvatarFile({ type: "image/png", size: 1024 })).toEqual({ status: "ok" })
	})

	it("accepts a file exactly at the size cap", () => {
		expect(validateAvatarFile({ type: "image/png", size: AVATAR_MAX_BYTES })).toEqual({ status: "ok" })
	})

	it("rejects an unsupported mime type before checking size", () => {
		expect(validateAvatarFile({ type: "image/gif", size: 1024 })).toEqual({ status: "invalidType" })
	})

	it("rejects a non-image mime type", () => {
		expect(validateAvatarFile({ type: "application/pdf", size: 1024 })).toEqual({ status: "invalidType" })
	})

	it("rejects a file over the size cap", () => {
		expect(validateAvatarFile({ type: "image/jpeg", size: AVATAR_MAX_BYTES + 1 })).toEqual({ status: "tooLarge" })
	})

	it("mime type check is case-insensitive", () => {
		expect(validateAvatarFile({ type: "IMAGE/JPEG", size: 1024 })).toEqual({ status: "ok" })
	})
})

describe("hasAcceptedAvatarDimensions", () => {
	it.each([
		["png", pngHeader],
		["jpeg", jpegHeader]
	])("accepts a %s up to the server's pixel limit and refuses one above it", (_, header) => {
		expect(hasAcceptedAvatarDimensions(header(4096, 4096))).toBe(true)
		expect(hasAcceptedAvatarDimensions(header(8192, 2048))).toBe(true)
		expect(hasAcceptedAvatarDimensions(header(4097, 4096))).toBe(false)
		expect(hasAcceptedAvatarDimensions(header(6016, 3384))).toBe(false)
	})

	it("refuses an aspect ratio above 100:1 in either direction", () => {
		expect(hasAcceptedAvatarDimensions(pngHeader(1000, 10))).toBe(true)
		expect(hasAcceptedAvatarDimensions(pngHeader(1001, 10))).toBe(false)
		expect(hasAcceptedAvatarDimensions(pngHeader(10, 1001))).toBe(false)
	})

	it("leaves an image whose size cannot be read to the server", () => {
		expect(hasAcceptedAvatarDimensions(new Uint8Array([1, 2, 3, 4]))).toBe(true)
		expect(hasAcceptedAvatarDimensions(new Uint8Array())).toBe(true)
	})
})
