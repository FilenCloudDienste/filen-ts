import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chatAttachmentName } from "@filen/shared"

const bytes = (name: string) => new TextEncoder().encode(name).length

describe("chatAttachmentName", () => {
	// Every test starts past the stamps of the ones before it, since the stamp only ever increases.
	let now = 9_000_000_000_000

	beforeEach(() => {
		now += 1_000
		vi.spyOn(Date, "now").mockReturnValue(now)
	})

	afterEach(() => {
		vi.mocked(Date.now).mockRestore()
	})

	it.each([
		["image.png", "image", ".png"],
		["a.tar.gz", "a.tar", ".gz"],
		["README", "README", ""],
		[".env", ".env", ""]
	])("stamps %j before its extension and leaves the rest alone", (name, base, extension) => {
		expect(chatAttachmentName(name)).toBe(`${base}.${now}${extension}`)
	})

	it("gives names made in one millisecond, or after the clock went back, distinct stamps", () => {
		expect(chatAttachmentName("a.png")).toBe(`a.${now}.png`)
		expect(chatAttachmentName("a.png")).toBe(`a.${now + 1}.png`)

		vi.mocked(Date.now).mockReturnValue(now - 500)

		expect(chatAttachmentName("a.png")).toBe(`a.${now + 2}.png`)
	})

	it("cuts only the base of a name the stamp would push past 255 bytes", () => {
		// 253 bytes, 267 stamped: 12 over, so 4 characters go.
		expect(chatAttachmentName(`${"あ".repeat(83)}.mp4`)).toBe(`${"あ".repeat(79)}.${now}.mp4`)
	})

	it("fills the limit exactly and leaves a name that just fits whole", () => {
		const name = chatAttachmentName(`${"a".repeat(237)}.mp4`)

		expect(name).toBe(`${"a".repeat(237)}.${now}.mp4`)
		expect(bytes(name)).toBe(255)
		expect(bytes(chatAttachmentName(`${"a".repeat(238)}.mp4`))).toBe(255)
	})

	it("never splits a surrogate pair", () => {
		const name = chatAttachmentName(`${"😀".repeat(62)}.mp4`)

		expect(name).toBe(`${"😀".repeat(59)}.${now}.mp4`)
		expect(name.isWellFormed()).toBe(true)
	})

	it("measures the composed form", () => {
		// 301 bytes decomposed, 202 composed.
		expect(chatAttachmentName(`${"e\u0301".repeat(99)}.mp4`)).toBe(`${"\u00e9".repeat(99)}.${now}.mp4`)
	})
})
