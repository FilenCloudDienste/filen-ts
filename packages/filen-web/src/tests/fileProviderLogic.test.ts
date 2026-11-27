import { describe, expect, it } from "vitest"
import type { DesktopFileProviderErrorCode, DesktopFileProviderState } from "@filen/shared/desktop"
import { mounts } from "@/locales/en/mounts"
import {
	FILE_PROVIDER_CALLOUT_KEY,
	FILE_PROVIDER_CALLOUT_TONE,
	FILE_PROVIDER_ERROR_KEY,
	FILE_PROVIDER_STATUS_KEY,
	FILE_PROVIDER_STATUS_TONE,
	fileProviderCallouts,
	fileProviderStatus,
	fileProviderSwitchLocked,
	fileProviderTextKey
} from "@/features/mounts/lib/fileProviderStatus.logic"

const CATALOG: Record<string, string> = mounts

const OFF: DesktopFileProviderState = { supported: true, enabled: false, lockBlocked: false, userEnabled: null, translocated: false }
const ON: DesktopFileProviderState = { ...OFF, enabled: true, userEnabled: true }

const ERROR_CODES = [
	"unsupported",
	"appLocked",
	"noSession",
	"translocated",
	"extensionMissing",
	"notFound",
	"timeout",
	"unknown",
	"notNtfs",
	"rootInvalid",
	"rootNotEmpty",
	"rootInUse",
	"rootOverlap",
	"unsyncedChanges",
	"signInFailed",
	"credentialStore",
	"elevated",
	"helperUnavailable",
	"fileInUse",
	"notHeld"
] as const satisfies readonly DesktopFileProviderErrorCode[]

describe("fileProviderStatus", () => {
	it("reads the shell's state", () => {
		expect(fileProviderStatus(null, null, null)).toBe("off")
		expect(fileProviderStatus(OFF, null, null)).toBe("off")
		expect(fileProviderStatus(ON, null, null)).toBe("on")
		expect(fileProviderStatus({ ...ON, userEnabled: false }, null, null)).toBe("needsEnabling")
		expect(fileProviderStatus({ ...ON, userEnabled: null }, null, null)).toBe("error")
	})

	it("shows a switch in flight, then a failure, over the state", () => {
		expect(fileProviderStatus(OFF, "enable", "unknown")).toBe("starting")
		expect(fileProviderStatus(ON, "disable", null)).toBe("stopping")
		expect(fileProviderStatus(ON, null, "timeout")).toBe("error")
	})

	it("shows no error for a refusal the elevated run explains, on Windows", () => {
		expect(fileProviderStatus({ ...OFF, elevated: true }, null, "elevated")).toBe("off")
		expect(fileProviderStatus({ ...OFF, elevated: true }, null, "timeout")).toBe("error")
		expect(fileProviderStatus({ ...ON, userEnabled: null, elevated: true }, null, "elevated")).toBe("error")
		expect(fileProviderStatus({ ...OFF, lockBlocked: true }, null, "appLocked")).toBe("error")
	})

	it("shows an error while switched on with a failure the shell tells on Windows", () => {
		expect(fileProviderStatus({ ...ON, failure: "signInFailed" }, null, null)).toBe("error")
		expect(fileProviderStatus({ ...OFF, failure: "extensionMissing" }, null, null)).toBe("off")
	})

	it("has a label and a tone for every status", () => {
		for (const key of Object.values(FILE_PROVIDER_STATUS_KEY)) {
			expect(CATALOG[key], key).toBeTypeOf("string")
		}

		expect(FILE_PROVIDER_STATUS_TONE).toEqual({
			off: "off",
			starting: "busy",
			stopping: "busy",
			on: "on",
			needsEnabling: "warning",
			error: "error"
		})
	})
})

describe("fileProviderSwitchLocked", () => {
	it("waits for the first read and for a call in flight", () => {
		expect(fileProviderSwitchLocked(null, null)).toBe(true)
		expect(fileProviderSwitchLocked(OFF, "enable")).toBe(true)
		expect(fileProviderSwitchLocked(OFF, null)).toBe(false)
	})

	it("keeps it from going on under an app lock or translocated, but always lets it go off", () => {
		expect(fileProviderSwitchLocked({ ...OFF, lockBlocked: true }, null)).toBe(true)
		expect(fileProviderSwitchLocked({ ...OFF, translocated: true }, null)).toBe(true)
		expect(fileProviderSwitchLocked({ ...ON, lockBlocked: true, translocated: true }, null)).toBe(false)
		expect(fileProviderSwitchLocked({ ...OFF, supported: false }, null)).toBe(true)
	})

	it("keeps it from going on in an elevated run on Windows, but lets it go off", () => {
		expect(fileProviderSwitchLocked({ ...OFF, elevated: true }, null)).toBe(true)
		expect(fileProviderSwitchLocked({ ...ON, userEnabled: null, elevated: true }, null)).toBe(false)
	})

	it("keeps it from going on without the helper on Windows, but lets it go off", () => {
		expect(fileProviderSwitchLocked({ ...OFF, failure: "extensionMissing" }, null)).toBe(true)
		expect(fileProviderSwitchLocked({ ...OFF, failure: "signInFailed" }, null)).toBe(false)
		expect(fileProviderSwitchLocked({ ...ON, failure: "extensionMissing" }, null)).toBe(false)
	})
})

describe("fileProviderCallouts", () => {
	it("tells nothing before the first read, while on, or while off with nothing in the way", () => {
		expect(fileProviderCallouts(null, null, "unknown")).toEqual([])
		expect(fileProviderCallouts(ON, null, null)).toEqual([])
		expect(fileProviderCallouts(OFF, null, null)).toEqual([])
	})

	it("asks to switch it on in System Settings, and tells a failed registration", () => {
		expect(fileProviderCallouts({ ...ON, userEnabled: false }, null, null)).toEqual(["needsEnabling"])
		expect(fileProviderCallouts({ ...ON, userEnabled: null }, null, null)).toEqual(["notRegistered"])
	})

	it("tells the app lock and translocation first, without repeating their refusals", () => {
		expect(fileProviderCallouts({ ...OFF, lockBlocked: true }, null, "appLocked")).toEqual(["lockBlocked"])
		expect(fileProviderCallouts({ ...OFF, translocated: true }, null, "translocated")).toEqual(["translocated"])
		expect(fileProviderCallouts({ ...OFF, translocated: true, lockBlocked: true }, null, "timeout")).toEqual([
			"translocated",
			"lockBlocked",
			"error"
		])
	})

	it("tells an elevated run on Windows in place of a failed registration, without repeating its refusal", () => {
		expect(fileProviderCallouts({ ...ON, userEnabled: null, elevated: true }, null, null)).toEqual(["elevated"])
		expect(fileProviderCallouts({ ...OFF, elevated: true }, null, "elevated")).toEqual(["elevated"])
		expect(fileProviderCallouts({ ...OFF, elevated: true }, null, "timeout")).toEqual(["elevated", "error"])
		expect(fileProviderStatus({ ...ON, userEnabled: null, elevated: true }, null, null)).toBe("error")
	})

	it("tells a root on Windows served without File Explorer's entries, only while it is on and nothing else is told", () => {
		expect(fileProviderCallouts({ ...ON, unbranded: true }, null, null)).toEqual(["unbranded"])
		expect(fileProviderStatus({ ...ON, unbranded: true }, null, null)).toBe("on")
		expect(fileProviderCallouts({ ...ON, unbranded: true }, null, "timeout")).toEqual(["error"])
		expect(fileProviderCallouts({ ...ON, unbranded: true }, "disable", null)).toEqual([])
		expect(fileProviderCallouts({ ...ON, userEnabled: null, unbranded: true }, null, null)).toEqual(["notRegistered"])
	})

	it("tells a switch-off on Windows held while its root is still in File Explorer, with the app lock and while a call runs", () => {
		expect(fileProviderCallouts({ ...OFF, held: true }, null, null)).toEqual(["held"])
		expect(fileProviderStatus({ ...OFF, held: true }, null, null)).toBe("off")
		expect(fileProviderCallouts({ ...OFF, lockBlocked: true, held: true }, null, null)).toEqual(["lockBlocked", "held"])
		expect(fileProviderCallouts({ ...OFF, held: true }, "enable", null)).toEqual(["held"])
		expect(fileProviderCallouts({ ...OFF, held: true }, null, "timeout")).toEqual(["held", "error"])
		// Says what holds while it waits, and promises no removal.
		expect(CATALOG[FILE_PROVIDER_CALLOUT_KEY.held]).toMatch(/couldn't remove your Filen directory from File Explorer yet/)
		expect(CATALOG[FILE_PROVIDER_CALLOUT_KEY.held]).toMatch(/stays listed there/)
		expect(CATALOG[FILE_PROVIDER_CALLOUT_KEY.held]).not.toMatch(/removes it once|can open the files/)
	})

	it("tells a root the helper holds in place of a held switch-off, and never reports it on", () => {
		expect(fileProviderCallouts({ ...OFF, held: true, rootHeld: true }, null, null)).toEqual(["rootHeld"])
		expect(fileProviderStatus({ ...OFF, held: true, rootHeld: true }, null, null)).toBe("off")
		// Its user signed in again but the hold could not be lifted (offline): on, but not served as it normally is.
		expect(fileProviderStatus({ ...ON, held: true, rootHeld: true }, null, null)).toBe("error")
		expect(fileProviderCallouts({ ...ON, held: true, rootHeld: true }, null, null)).toEqual(["rootHeld"])
		expect(fileProviderCallouts({ ...OFF, lockBlocked: true, held: true, rootHeld: true }, null, null)).toEqual([
			"lockBlocked",
			"rootHeld"
		])
		// What is true while it is held: listed, its files not on this PC not opened, signing in again lifts it.
		expect(CATALOG[FILE_PROVIDER_CALLOUT_KEY.rootHeld]).toMatch(/still in File Explorer/)
		expect(CATALOG[FILE_PROVIDER_CALLOUT_KEY.rootHeld]).toMatch(/files that aren't on this PC can't be opened/)
		expect(CATALOG[FILE_PROVIDER_CALLOUT_KEY.rootHeld]).not.toMatch(/anyone/)
		// Its session may be gone (a removal that failed for another reason than changed files), so nothing uploads then.
		expect(CATALOG[FILE_PROVIDER_CALLOUT_KEY.rootHeld]).not.toMatch(/upload/)
	})

	it("tells the failure the shell reports on Windows in place of a failed registration, and a missing helper while off", () => {
		expect(fileProviderCallouts({ ...ON, userEnabled: null, failure: "signInFailed" }, null, null)).toEqual(["failed"])
		expect(fileProviderCallouts({ ...ON, failure: "helperUnavailable" }, null, null)).toEqual(["failed"])
		expect(fileProviderCallouts({ ...ON, unbranded: true, failure: "helperUnavailable" }, null, null)).toEqual(["failed"])
		expect(fileProviderCallouts({ ...OFF, failure: "extensionMissing" }, null, null)).toEqual(["failed"])
		expect(fileProviderCallouts({ ...OFF, held: true, failure: "extensionMissing" }, null, null)).toEqual(["held", "failed"])
		// The page's own failure is told instead, once.
		expect(fileProviderCallouts({ ...OFF, failure: "extensionMissing" }, null, "extensionMissing")).toEqual(["error"])
		expect(fileProviderCallouts({ ...OFF, failure: "extensionMissing" }, "enable", null)).toEqual([])
		expect(CATALOG[fileProviderTextKey(FILE_PROVIDER_ERROR_KEY.extensionMissing, "win32")]).toMatch(/File Explorer/)
		expect(fileProviderTextKey(FILE_PROVIDER_ERROR_KEY.extensionMissing, "darwin")).toBe("errorBinaryInvalid")
	})

	it("tells a failure over the System Settings switch, and nothing but the blockers while a call runs", () => {
		expect(fileProviderCallouts({ ...ON, userEnabled: false }, null, "unknown")).toEqual(["error"])
		expect(fileProviderCallouts({ ...ON, userEnabled: false, lockBlocked: true }, "disable", "unknown")).toEqual(["lockBlocked"])
	})

	it("has a tone for every callout and a string for every one with its own text", () => {
		expect(Object.keys(FILE_PROVIDER_CALLOUT_TONE).sort()).toEqual([
			"elevated",
			"error",
			"failed",
			"held",
			"lockBlocked",
			"needsEnabling",
			"notRegistered",
			"rootHeld",
			"translocated",
			"unbranded"
		])

		for (const key of Object.values(FILE_PROVIDER_CALLOUT_KEY)) {
			expect(CATALOG[key], key).toBeTypeOf("string")
		}
	})
})

describe("fileProviderTextKey", () => {
	it("words Filen in Finder's texts for File Explorer on Windows only", () => {
		expect(fileProviderTextKey("mountsFinder", "win32")).toBe("mountsExplorer")
		expect(fileProviderTextKey("finderErrorUnsupported", "win32")).toBe("explorerErrorUnsupported")
		expect(fileProviderTextKey("mountsFinder", "darwin")).toBe("mountsFinder")
		expect(fileProviderTextKey("mountsFinder", undefined)).toBe("mountsFinder")
		expect(fileProviderTextKey("errorTimeout", "win32")).toBe("errorTimeout")
	})

	it("has a Windows text for every key the page shows there, and none mentions Finder or macOS", () => {
		const shown = [
			"mountsFinder",
			"finderEnable",
			"finderDescription",
			"finderOpen",
			"finderOpenDescription",
			"finderRecommended",
			// translocated is macOS's alone.
			...Object.entries(FILE_PROVIDER_ERROR_KEY)
				.filter(([code]) => code !== "translocated")
				.map(([, key]) => key),
			FILE_PROVIDER_CALLOUT_KEY.lockBlocked,
			FILE_PROVIDER_CALLOUT_KEY.held,
			FILE_PROVIDER_CALLOUT_KEY.rootHeld,
			FILE_PROVIDER_CALLOUT_KEY.notRegistered,
			FILE_PROVIDER_CALLOUT_KEY.unbranded
		] as const

		for (const key of shown) {
			const text = CATALOG[fileProviderTextKey(key, "win32")]

			expect(text, key).toBeTypeOf("string")
			expect(text, key).not.toMatch(/Finder|macOS|Mac\b/)
		}
	})
})

describe("FILE_PROVIDER_ERROR_KEY", () => {
	it("labels every error code", () => {
		expect(Object.keys(FILE_PROVIDER_ERROR_KEY).sort()).toEqual([...ERROR_CODES].sort())

		for (const [code, key] of Object.entries(FILE_PROVIDER_ERROR_KEY)) {
			expect(CATALOG[key], `${code} → ${key}`).toBeTypeOf("string")
		}
	})
})

describe("Filen in Finder copy", () => {
	it("says directory, never folder", () => {
		for (const [key, value] of Object.entries(CATALOG)) {
			if (key.startsWith("finder") || key === "mountsFinder") {
				expect(value.toLowerCase(), key).not.toContain("folder")
			}
		}
	})
})
