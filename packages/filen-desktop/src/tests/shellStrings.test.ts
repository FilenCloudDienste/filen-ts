import { describe, expect, it, vi } from "vitest"
import { DESKTOP_SHELL_STRING_MAX_LENGTH } from "@filen/shared/desktopShellStrings"
import { memoryFile } from "./fileFakes.ts"

// Module state (the current language) is per test file; each test loads a fresh copy.
async function load() {
	vi.resetModules()

	return {
		strings: await import("../main/shellStrings.ts"),
		tray: await import("../main/tray.ts"),
		menu: await import("../main/menu.ts")
	}
}

const OVER_LONG = "x".repeat(DESKTOP_SHELL_STRING_MAX_LENGTH + 1)

const german = {
	language: "de",
	strings: {
		shellOpen: "Filen öffnen",
		shellTrayDriveMounted: "Netzlaufwerk: eingehängt unter {{path}}",
		shellNotifyDriveStopped: "Das Netzlaufwerk wurde beendet.",
		shellMenuSettings: "Einstellungen…",
		shellSignOutUploadingDetail_one: "{{count}} Datei fehlt noch.",
		shellSignOutUploadingDetail_other: "{{count}} Dateien fehlen noch."
	}
}

describe("shell strings", () => {
	it("shows English until the page reports a language", async () => {
		const { strings, tray } = await load()

		expect(strings.shellText("shellOpen")).toBe("Open Filen")
		expect(strings.shellPlural("shellSignOutUploadingDetail", 1)).toBe(
			"1 file is not uploaded yet. If you sign out now, it finishes uploading when you sign in again."
		)
		expect(tray.roleFailureMessage(["drive", "s3"])).toBe("Mounts stopped. Open Filen to see why.")
	})

	it("adopts the page's text, fills placeholders and falls back to English per key", async () => {
		const { strings, tray, menu } = await load()
		const file = memoryFile()

		expect(strings.applyShellStrings(german, file, vi.fn())).toBe(true)
		expect(strings.shellText("shellOpen")).toBe("Filen öffnen")
		expect(strings.shellText("shellQuit")).toBe("Quit Filen")
		expect(tray.roleFailureMessage(["drive"])).toBe("Das Netzlaufwerk wurde beendet.")
		expect(tray.trayStatusLines("idle", "idle", { state: "running" } as never, "/mnt/filen", "running")).toContain(
			"Netzlaufwerk: eingehängt unter /mnt/filen"
		)
		expect(strings.shellPlural("shellSignOutUploadingDetail", 3)).toBe("3 Dateien fehlen noch.")

		const appMenu = menu.menuTemplate({
			shortcuts: {},
			devTools: false,
			transport: "none",
			smoothTransitions: false,
			assistantHidden: false,
			locked: false,
			onAction: vi.fn(),
			onLock: null,
			onClose: vi.fn(),
			onZoom: vi.fn(),
			onWebsite: vi.fn()
		})[0]

		expect(JSON.stringify(appMenu)).toContain("Einstellungen…")
	})

	it("picks the plural form the language selects", async () => {
		const { strings } = await load()

		strings.applyShellStrings(
			{
				language: "ru",
				strings: {
					shellSignOutUploadingDetail_one: "{{count}} файл",
					shellSignOutUploadingDetail_few: "{{count}} файла",
					shellSignOutUploadingDetail_many: "{{count}} файлов",
					shellSignOutUploadingDetail_other: "{{count}} файла (other)"
				}
			},
			memoryFile(),
			vi.fn()
		)

		expect(strings.shellPlural("shellSignOutUploadingDetail", 1)).toBe("1 файл")
		expect(strings.shellPlural("shellSignOutUploadingDetail", 3)).toBe("3 файла")
		expect(strings.shellPlural("shellSignOutUploadingDetail", 5)).toBe("5 файлов")
	})

	it("words the taskbar badge's unread count per plural form, translated once the page sends it", async () => {
		const { strings } = await load()

		expect(strings.shellPlural("shellBadgeUnread", 1)).toBe("1 unread")
		expect(strings.shellPlural("shellBadgeUnread", 5)).toBe("5 unread")

		strings.applyShellStrings(
			{ language: "de", strings: { shellBadgeUnread_one: "{{count}} ungelesen", shellBadgeUnread_other: "{{count}} ungelesene" } },
			memoryFile(),
			vi.fn()
		)

		expect(strings.shellPlural("shellBadgeUnread", 1)).toBe("1 ungelesen")
		expect(strings.shellPlural("shellBadgeUnread", 5)).toBe("5 ungelesene")
	})

	it("ignores malformed payloads, unknown keys and an unchanged repeat", async () => {
		const { strings } = await load()
		const file = memoryFile()

		expect(strings.applyShellStrings({ language: "de" }, file, vi.fn())).toBe(false)
		expect(strings.applyShellStrings({ language: "de", strings: { shellOpen: 1 } }, file, vi.fn())).toBe(false)
		expect(strings.applyShellStrings({ language: "de", strings: { shellOpen: OVER_LONG } }, file, vi.fn())).toBe(false)
		expect(strings.applyShellStrings({ language: "not a tag!", strings: {} }, file, vi.fn())).toBe(false)
		expect(strings.applyShellStrings({ language: "de", strings: { injected: "x", shellOpen: "" } }, file, vi.fn())).toBe(true)
		expect(strings.shellText("shellOpen")).toBe("Open Filen")
		expect(strings.applyShellStrings({ language: "de", strings: { injected: "x" } }, file, vi.fn())).toBe(false)
	})

	it("drops only an over-long or non-string entry and says which", async () => {
		const { strings } = await load()
		const file = memoryFile()
		const warn = vi.fn()
		const payload = {
			language: "de",
			strings: {
				...german.strings,
				shellQuit: 1,
				shellSignOutCloudFilesBusyDetail: OVER_LONG,
				shellSignOutUploadingDetail_one: OVER_LONG
			}
		}

		expect(strings.applyShellStrings(payload, file, warn)).toBe(true)
		expect(strings.shellText("shellOpen")).toBe("Filen öffnen")
		expect(strings.shellText("shellQuit")).toBe("Quit Filen")
		expect(strings.shellText("shellSignOutCloudFilesBusyDetail")).not.toBe(OVER_LONG)
		expect(strings.shellPlural("shellSignOutUploadingDetail", 1)).toBe("1 Dateien fehlen noch.")
		expect(warn).toHaveBeenCalledExactlyOnceWith(
			"shell strings dropped: shellSignOutUploadingDetail_one, shellQuit, shellSignOutCloudFilesBusyDetail"
		)
		await vi.waitFor(() => {
			expect(file.text()).toContain("Filen öffnen")
		})
		expect(file.text()).not.toContain(OVER_LONG)
	})

	it("keeps the current text when every entry of a payload is dropped", async () => {
		const { strings } = await load()
		const warn = vi.fn()

		strings.applyShellStrings(german, memoryFile(), vi.fn())

		expect(strings.applyShellStrings({ language: "fr", strings: { shellOpen: OVER_LONG } }, memoryFile(), warn)).toBe(false)
		expect(strings.shellText("shellOpen")).toBe("Filen öffnen")
		expect(warn).toHaveBeenCalledOnce()
	})

	it("names the directory of unsaved edits the way it is created when a translation quotes the English name", async () => {
		const file = memoryFile()
		const { strings } = await load()
		const payload = {
			language: "de",
			strings: {
				shellOpenInAppSignOutDetail_one: "Die Datei wird in den Ordner Filen unsaved edits verschoben.",
				shellOpenInAppUnsavedDirectory: "Ungespeicherte $& Änderungen"
			}
		}

		expect(strings.applyShellStrings(payload, file, vi.fn())).toBe(true)
		expect(strings.shellPlural("shellOpenInAppSignOutDetail", 1)).toBe(
			"Die Datei wird in den Ordner Ungespeicherte $& Änderungen verschoben."
		)
		expect(strings.applyShellStrings(payload, file, vi.fn())).toBe(false)

		// Without a translated name the directory is created under the English one.
		const untranslated = { language: "de", strings: { ...payload.strings, shellOpenInAppUnsavedDirectory: "" } }

		expect(strings.applyShellStrings(untranslated, file, vi.fn())).toBe(true)
		expect(strings.shellPlural("shellOpenInAppSignOutDetail", 1)).toBe(payload.strings.shellOpenInAppSignOutDetail_one)
	})

	it("names the directory of unsaved edits correctly from a copy stored with the English name", async () => {
		const { strings } = await load()
		const stored = {
			language: "de",
			strings: {
				shellOpenInAppSignOutDetail_other: "Sie werden in den Ordner Filen unsaved edits verschoben.",
				shellOpenInAppUnsavedDirectory: "Ungespeicherte Filen-Änderungen"
			}
		}

		await strings.loadShellStrings(memoryFile(Buffer.from(JSON.stringify(stored))), vi.fn())

		expect(strings.shellPlural("shellOpenInAppSignOutDetail", 2)).toBe(
			"Sie werden in den Ordner Ungespeicherte Filen-Änderungen verschoben."
		)
	})

	it("stores the text and reads it back on the next start", async () => {
		const file = memoryFile()
		const first = await load()

		first.strings.applyShellStrings(german, file, vi.fn())
		await vi.waitFor(() => {
			expect(file.writes).toBe(1)
		})

		const second = await load()

		await second.strings.loadShellStrings(file, vi.fn())

		expect(second.strings.shellText("shellOpen")).toBe("Filen öffnen")
	})

	it("starts in English when the stored copy is unreadable", async () => {
		const { strings } = await load()
		const warn = vi.fn()

		await strings.loadShellStrings(memoryFile(Buffer.from("{not json")), warn)

		expect(strings.shellText("shellOpen")).toBe("Open Filen")
		expect(warn).toHaveBeenCalledOnce()
	})
})
