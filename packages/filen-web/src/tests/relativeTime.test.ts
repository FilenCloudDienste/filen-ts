import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TFunction } from "i18next"
import { formatRelativeTime } from "@/lib/relativeTime"
import { formatShortDate } from "@/lib/formatDate"

// A stand-in for the i18next t: echoes the key and, for the plural keys, the resolved count — so a
// single assertion pins down BOTH which branch fired and the number it carried.
const t = ((key: string, options?: { count?: number }): string =>
	options?.count === undefined ? key : `${key}:${String(options.count)}`) as unknown as TFunction

const NOW = new Date("2026-07-12T12:00:00.000Z").getTime()
const DAY = 24 * 60 * 60 * 1000

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(NOW)
})

afterEach(() => {
	vi.useRealTimers()
})

describe("formatRelativeTime", () => {
	it("uses web's camelCase keys", () => {
		expect(formatRelativeTime(NOW, t, NOW)).toBe("relativeJustNow")
		expect(formatRelativeTime(NOW - 5 * 60 * 1000, t, NOW)).toBe("relativeMinutesAgo:5")
		expect(formatRelativeTime(NOW - 3 * 60 * 60 * 1000, t, NOW)).toBe("relativeHoursAgo:3")
		expect(formatRelativeTime(NOW - 2 * DAY, t, NOW)).toBe("relativeDaysAgo:2")
	})

	it("uses the inline keys for a label inside a sentence", () => {
		expect(formatRelativeTime(NOW, t, NOW, { inline: true })).toBe("relativeJustNowInline")
		expect(formatRelativeTime(NOW - 5 * 60 * 1000, t, NOW, { inline: true })).toBe("relativeMinutesAgoInline:5")
		expect(formatRelativeTime(NOW - 3 * 60 * 60 * 1000, t, NOW, { inline: true })).toBe("relativeHoursAgoInline:3")
		expect(formatRelativeTime(NOW - 2 * DAY, t, NOW, { inline: true })).toBe("relativeDaysAgoInline:2")
		expect(formatRelativeTime(NOW - 7 * DAY, t, NOW, { inline: true })).toBe(formatShortDate(NOW - 7 * DAY))
	})

	it("measures against the passed clock, not the system time", () => {
		expect(formatRelativeTime(NOW, t, NOW + 2 * 60 * 60 * 1000)).toBe("relativeHoursAgo:2")
	})

	it("falls back to the locale date (no time) at and beyond the cutoff", () => {
		for (const old of [NOW - 7 * DAY, NOW - 30 * DAY]) {
			const result = formatRelativeTime(old, t, NOW)

			// Not one of the relative keys — the absolute branch produced a real date string.
			expect(result).not.toContain("relative")
			expect(result).toBe(formatShortDate(old))
		}
	})
})
