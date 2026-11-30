import { type } from "arktype"

// The "Update ready" toast shows at most once in this long, whichever version waits: a version that becomes ready
// within it waits, while the tray and Settings already offer it.
export const UPDATE_REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000
// In userData: when the toast last showed.
export const UPDATE_REMINDER_FILE = "update-reminder.json"

// A last showing further ahead than this means the clock moved back: due again rather than silent for that long.
const FUTURE_TOLERANCE_MS = 60 * 1000

const reminderSchema = type({ "+": "reject", version: "1", shownAt: "number.integer >= 0" })

export interface UpdateReminderRecord {
	version: 1
	shownAt: number
}

// The stored record, or null for a missing, foreign or damaged file (the reminder is then due).
export function parseUpdateReminder(text: string | null): UpdateReminderRecord | null {
	if (text === null) {
		return null
	}

	let json: unknown

	try {
		json = JSON.parse(text)
	} catch {
		return null
	}

	const record = reminderSchema(json)

	return record instanceof type.errors ? null : record
}

export function reminderDue(last: UpdateReminderRecord | null, now: number): boolean {
	return last === null || last.shownAt - now > FUTURE_TOLERANCE_MS || now - last.shownAt >= UPDATE_REMINDER_INTERVAL_MS
}

// Only a window the user is looking at gets the toast: one hidden, minimized, in the background or still loading would
// spend the day's reminder unseen.
export function windowInUse(window: { visible: boolean; minimized: boolean; focused: boolean; loaded: boolean }): boolean {
	return window.visible && !window.minimized && window.focused && window.loaded
}
