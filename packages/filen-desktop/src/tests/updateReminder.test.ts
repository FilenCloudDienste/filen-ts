import { describe, expect, it } from "vitest"
import { parseUpdateReminder, reminderDue, UPDATE_REMINDER_INTERVAL_MS, windowInUse } from "../main/updateReminder.ts"

const now = 1_800_000_000_000

describe("update reminder", () => {
	it("reminds at most once a day across versions", () => {
		expect(UPDATE_REMINDER_INTERVAL_MS).toBe(86_400_000)
		expect(reminderDue(null, now)).toBe(true)
		// Shown for an earlier version: a version that became ready since still waits out the day.
		expect(reminderDue({ version: 1, shownAt: now - 86_399_999 }, now)).toBe(false)
		expect(reminderDue({ version: 1, shownAt: now - 86_400_000 }, now)).toBe(true)
	})

	it("a shownAt in the future counts as due", () => {
		expect(reminderDue({ version: 1, shownAt: now + 60_001 }, now)).toBe(true)
		expect(reminderDue({ version: 1, shownAt: now + 60_000 }, now)).toBe(false)
	})

	it("reads only its own record", () => {
		const record = { version: 1, shownAt: now }

		expect(parseUpdateReminder(JSON.stringify(record))).toEqual(record)
		expect(parseUpdateReminder(null)).toBeNull()
		expect(parseUpdateReminder(JSON.stringify({ ...record, extra: true }))).toBeNull()
		expect(parseUpdateReminder(JSON.stringify({ ...record, version: 2 }))).toBeNull()
		expect(parseUpdateReminder(JSON.stringify({ ...record, shownAt: -1 }))).toBeNull()
		expect(parseUpdateReminder(JSON.stringify({ ...record, shownAt: 1.5 }))).toBeNull()
		expect(parseUpdateReminder("{not json")).toBeNull()
		expect(parseUpdateReminder("null")).toBeNull()
	})

	const used = { visible: true, minimized: false, focused: true, loaded: true }

	it("counts a visible, focused, loaded window as in use", () => {
		expect(windowInUse(used)).toBe(true)
	})

	it.each([
		["hidden", { ...used, visible: false }],
		["minimized", { ...used, minimized: true }],
		["unfocused", { ...used, focused: false }],
		["loading", { ...used, loaded: false }]
	])("never reminds a %s window", (_name, window) => {
		expect(windowInUse(window)).toBe(false)
	})
})
