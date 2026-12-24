import { describe, expect, it } from "vitest"
import { MAX_CHAT_MESSAGE_LENGTH, chatMessageRoom, exceedsChatMessageLimit } from "@filen/shared"

// The longer of the two envelopes a chat key makes: 27 characters, then the base64 of the JSON and its 16-byte tag.
function sentBytes(message: string): number {
	return 27 + 4 * Math.ceil((new TextEncoder().encode(JSON.stringify({ message: message.trim() })).length + 16) / 3)
}

describe("exceedsChatMessageLimit", () => {
	it("allows 49,101 plain characters", () => {
		expect(MAX_CHAT_MESSAGE_LENGTH).toBe(49_101)
		expect(exceedsChatMessageLimit("a".repeat(49_101))).toBe(false)
		expect(exceedsChatMessageLimit("a".repeat(49_102))).toBe(true)
	})

	it.each([
		["plain", "a", 1],
		["quote", '"', 2],
		["backslash", "\\", 2],
		["line break inside the text", "\n", 2],
		["control", "\u0001", 6],
		["Cyrillic", "\u0436", 2],
		["Chinese", "\u6f22", 3],
		["emoji", "\ud83d\ude00", 4]
	])("draws the line where the server does: %s", (_name, character, bytes) => {
		// Line breaks at either end would be trimmed.
		const text = (count: number) => `x${character.repeat(count)}y`
		const fitting = Math.floor((MAX_CHAT_MESSAGE_LENGTH - 2) / bytes)

		expect(sentBytes(text(fitting))).toBeLessThanOrEqual(65_535)
		expect(sentBytes(text(fitting + 1))).toBeGreaterThan(65_535)
		expect(exceedsChatMessageLimit(text(fitting))).toBe(false)
		expect(exceedsChatMessageLimit(text(fitting + 1))).toBe(true)
	})

	it("refuses 16,400 Chinese characters", () => {
		expect(exceedsChatMessageLimit("\u6f22".repeat(16_400))).toBe(true)
	})

	it("measures the trimmed text, which is what is sent", () => {
		expect(exceedsChatMessageLimit(`  ${"a".repeat(49_101)}\n\n`)).toBe(false)
	})
})

describe("chatMessageRoom", () => {
	it("counts every code unit as JSON and UTF-8 do", () => {
		const encoder = new TextEncoder()
		const wrong: number[] = []

		for (let code = 0; code <= 0xffff; code++) {
			const text = `x${String.fromCharCode(code)}y`

			if (MAX_CHAT_MESSAGE_LENGTH - chatMessageRoom(text) !== encoder.encode(JSON.stringify(text)).length - 2) {
				wrong.push(code)
			}
		}

		expect(wrong).toEqual([])
		expect(chatMessageRoom("\ud83d\ude00")).toBe(MAX_CHAT_MESSAGE_LENGTH - 4)
	})

	it("is how many plain characters still fit, then how many at the end do not", () => {
		expect(chatMessageRoom("")).toBe(49_101)
		expect(chatMessageRoom("a".repeat(49_100))).toBe(1)
		expect(chatMessageRoom("a".repeat(49_104))).toBe(-3)
		expect(chatMessageRoom("\u6f22".repeat(16_367))).toBe(0)
		expect(chatMessageRoom("\u6f22".repeat(16_369))).toBe(-2)
	})
})
