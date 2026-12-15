import { type } from "arktype"
import type { DesktopClientSpeed, DesktopPrefs, DesktopSpeed } from "@filen/shared/desktop"
import { DEFAULT_DESKTOP_LOCK_AFTER_SECONDS, DESKTOP_LOCK_AFTER_SECONDS } from "@filen/shared/desktopLock"
import { type AtomicFile, readStoreFile } from "./atomicFile.ts"
import {
	DEFAULT_TRANSFER_PERFORMANCE_PRESET,
	DESKTOP_WEB_TRANSFER_PRESET_VALUES,
	FILES_AT_ONCE_MAX,
	filesAtOnceOf
} from "@filen/shared/transferPresets"
import { absolutePathSchema, type NativeSpeed, speedSchema } from "../shared/nativeProtocol.ts"
import { serialQueue } from "../shared/serial.ts"

const DEFAULT_CLIENT_SPEED: DesktopClientSpeed = {
	preset: DEFAULT_TRANSFER_PERFORMANCE_PRESET,
	customConcurrency: DESKTOP_WEB_TRANSFER_PRESET_VALUES[DEFAULT_TRANSFER_PERFORMANCE_PRESET].concurrency,
	uploadKbps: 0,
	downloadKbps: 0
}

export const DEFAULT_PREFS: DesktopPrefs = {
	minimizeToTray: false,
	startMinimized: false,
	launchAtLogin: false,
	lockAfterSeconds: DEFAULT_DESKTOP_LOCK_AFTER_SECONDS,
	chatNotifications: true,
	contactNotifications: true,
	syncNotifications: true,
	// Silent unless the user opts in: notifications carry no sound by default.
	notificationSound: false,
	downloadDirectory: null,
	speed: { sync: DEFAULT_CLIENT_SPEED, transfers: DEFAULT_CLIENT_SPEED },
	// Auto for both: each follows its speed preset.
	filesAtOnce: {}
}

// A segment's number or a Custom one. A build that offered only the segments drops a Custom value (only this key) and
// runs Auto.
const filesAtOnceOverrideSchema = type.number.divisibleBy(1).atLeast(1).atMost(FILES_AT_ONCE_MAX)

// What the renderer may send: known fields only, each optional. It may reset the download directory to "ask", never
// set a path: only main's own directory picker does (`setDownloadDirectory`).
export const prefsPatchSchema = type({
	"minimizeToTray?": "boolean",
	"startMinimized?": "boolean",
	"launchAtLogin?": "boolean",
	"lockAfterSeconds?": type.enumerated(...DESKTOP_LOCK_AFTER_SECONDS),
	"chatNotifications?": "boolean",
	"contactNotifications?": "boolean",
	"syncNotifications?": "boolean",
	"notificationSound?": "boolean",
	"downloadDirectory?": "null",
	"speed?": speedSchema,
	// A key of its own, not part of `speed`: an older build drops it (it reads keys one by one) and keeps the speed. The
	// page sends both cards' overrides together: a patch replaces the whole object, as it does `speed`.
	"filesAtOnce?": type({ "transfers?": filesAtOnceOverrideSchema, "sync?": filesAtOnceOverrideSchema, "+": "reject" }),
	"+": "reject"
})

export type PrefsPatch = typeof prefsPatchSchema.infer

// What the file may hold: the page's fields plus a stored download directory.
const storedPrefsSchema = prefsPatchSchema.omit("downloadDirectory").merge({
	"downloadDirectory?": absolutePathSchema.or("null"),
	"+": "reject"
})

// A missing or unparsable file is the defaults. Each field is checked on its own, so a pref added later reads as its
// default from an older file, and one invalid value (an edited file, a choice no longer offered) resets only itself;
// unknown keys are dropped.
export function parsePrefs(data: string | null): DesktopPrefs {
	if (data === null) {
		return DEFAULT_PREFS
	}

	let json: unknown

	try {
		json = JSON.parse(data)
	} catch {
		return DEFAULT_PREFS
	}

	if (typeof json !== "object" || json === null || Array.isArray(json)) {
		return DEFAULT_PREFS
	}

	const prefs = { ...DEFAULT_PREFS }

	for (const [key, value] of Object.entries(json as Record<string, unknown>)) {
		const field = storedPrefsSchema({ [key]: value })

		if (!(field instanceof type.errors)) {
			Object.assign(prefs, field)
		}
	}

	return prefs
}

// The files-at-once cap of one client: its override, else its preset's own.
function clientFilesAtOnce(prefs: DesktopPrefs, name: keyof DesktopSpeed): number {
	return filesAtOnceOf(prefs.speed[name].preset, prefs.filesAtOnce?.[name])
}

// What the native host's clients run with, resolved: the host never sees an override.
export function nativeSpeedOf(prefs: DesktopPrefs): NativeSpeed {
	return {
		speed: prefs.speed,
		filesAtOnce: { sync: clientFilesAtOnce(prefs, "sync"), transfers: clientFilesAtOnce(prefs, "transfers") }
	}
}

// The Transfers card's cap, which the Cloud Files helper and the Finder extension also run with.
export function transfersFilesAtOnce(prefs: DesktopPrefs): number {
	return clientFilesAtOnce(prefs, "transfers")
}

export interface PrefsStore {
	get(): DesktopPrefs
	set(patch: PrefsPatch): Promise<DesktopPrefs>
	// An absolute path chosen in main's directory picker, or null to ask every time.
	setDownloadDirectory(path: string | null): Promise<DesktopPrefs>
}

// Read once at startup and served from memory. Writes run one at a time (they share the file's temp sibling); a failed
// write rejects the set and keeps the in-memory prefs as they were.
export async function loadPrefs(file: AtomicFile, warn: (message: string) => void): Promise<PrefsStore> {
	const stored = await readStoreFile(file, parsePrefs, DEFAULT_PREFS, "prefs", warn)
	let current = stored.value
	const serial = serialQueue()

	function apply(patch: Partial<DesktopPrefs>): Promise<DesktopPrefs> {
		return serial(async () => {
			current = (await stored.beforeWrite()) ?? current

			const next = { ...current, ...patch }

			await file.write(Buffer.from(JSON.stringify(next)))
			current = next

			return next
		})
	}

	return {
		get: () => current,
		set: apply,
		setDownloadDirectory: downloadDirectory => {
			if (downloadDirectory !== null && !absolutePathSchema.allows(downloadDirectory)) {
				return Promise.reject(new Error("invalid download directory"))
			}

			return apply({ downloadDirectory })
		}
	}
}
