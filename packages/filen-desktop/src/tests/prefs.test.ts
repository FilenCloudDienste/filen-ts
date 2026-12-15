import { type } from "arktype"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { DEFAULT_PREFS, loadPrefs, nativeSpeedOf, parsePrefs, prefsPatchSchema, transfersFilesAtOnce } from "../main/prefs.ts"
import { memoryFile } from "./fileFakes.ts"

describe("parsePrefs", () => {
	it("falls back to the defaults for a missing, unparsable or non-object file", () => {
		expect(parsePrefs(null)).toEqual(DEFAULT_PREFS)
		expect(parsePrefs("{")).toEqual(DEFAULT_PREFS)
		expect(parsePrefs("[]")).toEqual(DEFAULT_PREFS)
		expect(parsePrefs("null")).toEqual(DEFAULT_PREFS)
		expect(parsePrefs("3")).toEqual(DEFAULT_PREFS)
	})

	it("resets only an invalid field to its default", () => {
		expect(parsePrefs(JSON.stringify({ minimizeToTray: "yes", startMinimized: true }))).toEqual({
			...DEFAULT_PREFS,
			startMinimized: true
		})
		expect(parsePrefs(JSON.stringify({ lockAfterSeconds: 7200, launchAtLogin: true }))).toEqual({
			...DEFAULT_PREFS,
			launchAtLogin: true
		})
		expect(parsePrefs(JSON.stringify({ lockAfterSeconds: 3600 }))).toEqual({ ...DEFAULT_PREFS, lockAfterSeconds: 3600 })
	})

	it("drops the pre-split notifications key", () => {
		const prefs = parsePrefs(JSON.stringify({ notifications: false }))

		expect(prefs).toEqual(DEFAULT_PREFS)
		expect(prefs).not.toHaveProperty("notifications")
	})

	it("fills missing fields with their defaults and drops unknown ones", () => {
		expect(parsePrefs(JSON.stringify({ minimizeToTray: true, legacy: 1 }))).toEqual({ ...DEFAULT_PREFS, minimizeToTray: true })
	})

	it("reads a stored download directory", () => {
		const directory = path.resolve("Downloads")

		expect(parsePrefs(JSON.stringify({ downloadDirectory: directory }))).toEqual({ ...DEFAULT_PREFS, downloadDirectory: directory })
	})

	it("a relative or NUL path in the file reads as null", () => {
		expect(parsePrefs(JSON.stringify({ downloadDirectory: "Downloads" })).downloadDirectory).toBeNull()
		expect(parsePrefs(JSON.stringify({ downloadDirectory: "/a\u0000b" })).downloadDirectory).toBeNull()
		expect(parsePrefs(JSON.stringify({ downloadDirectory: 3, startMinimized: true }))).toEqual({
			...DEFAULT_PREFS,
			startMinimized: true
		})
	})

	it("defaults to notifications and their sound on, a 5 minute lock and everything else off", () => {
		expect(DEFAULT_PREFS).toEqual({
			minimizeToTray: false,
			startMinimized: false,
			launchAtLogin: false,
			lockAfterSeconds: 300,
			chatNotifications: true,
			contactNotifications: true,
			syncNotifications: true,
			notificationSound: false,
			downloadDirectory: null,
			speed: {
				sync: { preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 },
				transfers: { preset: "balanced", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 }
			},
			filesAtOnce: {}
		})
	})
})

describe("prefsPatchSchema", () => {
	it("takes known fields with valid values only", () => {
		expect(prefsPatchSchema({ chatNotifications: false })).toEqual({ chatNotifications: false })
		expect(prefsPatchSchema({ chatNotifications: "false" })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ notifications: false })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ other: true })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema(null)).toBeInstanceOf(type.errors)
	})

	it("the page cannot set a path", () => {
		expect(prefsPatchSchema({ downloadDirectory: "/Users/a/Downloads" })).toBeInstanceOf(type.errors)
	})

	it("the page can set null", () => {
		expect(prefsPatchSchema({ downloadDirectory: null })).toEqual({ downloadDirectory: null })
	})

	it("takes only the offered lock-after choices", () => {
		expect(prefsPatchSchema({ lockAfterSeconds: 0 })).toEqual({ lockAfterSeconds: 0 })
		expect(prefsPatchSchema({ lockAfterSeconds: 86400 })).toEqual({ lockAfterSeconds: 86400 })
		expect(prefsPatchSchema({ lockAfterSeconds: 7200 })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ lockAfterSeconds: "300" })).toBeInstanceOf(type.errors)
	})
})

describe("speed", () => {
	const speed = {
		sync: { preset: "batterySaver", customConcurrency: 48, uploadKbps: 0, downloadKbps: 500 },
		transfers: { preset: "maximum", customConcurrency: 48, uploadKbps: 1000, downloadKbps: 0 }
	} as const

	it("the page sets both clients' speed, validated", () => {
		expect(prefsPatchSchema({ speed })).toEqual({ speed })
		expect(prefsPatchSchema({ speed: { sync: speed.sync } })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ speed: { ...speed, sync: { ...speed.sync, preset: "turbo" } } })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ speed: { ...speed, sync: { ...speed.sync, uploadKbps: -5 } } })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ speed: { ...speed, sync: { ...speed.sync, uploadKbps: 10_240_000 } } })).not.toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ speed: { ...speed, sync: { ...speed.sync, uploadKbps: 10_240_001 } } })).toBeInstanceOf(type.errors)
	})

	it("reads a stored speed, and an invalid one as the defaults", () => {
		expect(parsePrefs(JSON.stringify({ speed }))).toEqual({ ...DEFAULT_PREFS, speed })
		expect(parsePrefs(JSON.stringify({ speed: { ...speed, transfers: { preset: "maximum" } }, minimizeToTray: true }))).toEqual({
			...DEFAULT_PREFS,
			minimizeToTray: true
		})
	})

	it("persists a set speed", async () => {
		const file = memoryFile()
		const store = await loadPrefs(file, vi.fn())

		await expect(store.set({ speed })).resolves.toEqual({ ...DEFAULT_PREFS, speed })
		expect(parsePrefs(file.text())).toEqual({ ...DEFAULT_PREFS, speed })
	})
})

describe("filesAtOnce", () => {
	const speed = {
		sync: { preset: "batterySaver", customConcurrency: 48, uploadKbps: 0, downloadKbps: 500 },
		transfers: { preset: "maximum", customConcurrency: 48, uploadKbps: 1000, downloadKbps: 0 }
	} as const

	it("reads an older file without it as Auto, keeping its speed", () => {
		const prefs = parsePrefs(JSON.stringify({ minimizeToTray: true, speed }))

		expect(prefs).toEqual({ ...DEFAULT_PREFS, minimizeToTray: true, speed, filesAtOnce: {} })
		expect(nativeSpeedOf(prefs)).toEqual({ speed, filesAtOnce: { sync: 2, transfers: 0 } })
	})

	it("reads a stored override and resets only an invalid one to Auto", () => {
		expect(parsePrefs(JSON.stringify({ speed, filesAtOnce: { transfers: 5 } }))).toEqual({
			...DEFAULT_PREFS,
			speed,
			filesAtOnce: { transfers: 5 }
		})
		expect(parsePrefs(JSON.stringify({ speed, filesAtOnce: { transfers: 4, sync: 100 } }))).toEqual({
			...DEFAULT_PREFS,
			speed,
			filesAtOnce: { transfers: 4, sync: 100 }
		})

		for (const filesAtOnce of [{ transfers: 101 }, { sync: 0 }, { sync: 2.5 }, { transfers: "5" }, { mounts: 1 }, 3, null]) {
			expect(parsePrefs(JSON.stringify({ speed, filesAtOnce })), JSON.stringify(filesAtOnce)).toEqual({ ...DEFAULT_PREFS, speed })
		}
	})

	it("is a key of its own, which a build that predates it drops without touching speed", () => {
		// What such a build checks each stored key against: everything but filesAtOnce, unknown keys refused.
		const older = prefsPatchSchema.omit("filesAtOnce")
		const stored = { speed, filesAtOnce: { transfers: 10, sync: 1 } }
		const kept = Object.entries(stored).filter(([key, value]) => !(older({ [key]: value }) instanceof type.errors))

		expect(kept.map(([key]) => key)).toEqual(["speed"])
		expect(prefsPatchSchema(stored)).toEqual(stored)
	})

	it("is dropped alone, as Auto, by a build that offered only the segments", () => {
		// What such a build checks the key against: the five segment numbers.
		const segments = type({ "transfers?": "1 | 2 | 3 | 5 | 10", "sync?": "1 | 2 | 3 | 5 | 10", "+": "reject" })
		const older = prefsPatchSchema.omit("filesAtOnce").merge({ "filesAtOnce?": segments })
		const custom = { transfers: { ...speed.transfers, uploadKbps: 2560, downloadKbps: 102 }, sync: speed.sync }
		const stored = { speed: custom, filesAtOnce: { transfers: 42, sync: 1 } }
		const kept = Object.entries(stored).filter(([key, value]) => !(older({ [key]: value }) instanceof type.errors))

		expect(kept.map(([key]) => key)).toEqual(["speed"])
		expect(parsePrefs(JSON.stringify(stored))).toEqual({ ...DEFAULT_PREFS, ...stored })
	})

	it("the page sets either card's override from 1 to 100 or Auto, nothing else", () => {
		expect(prefsPatchSchema({ filesAtOnce: { transfers: 10 } })).toEqual({ filesAtOnce: { transfers: 10 } })
		expect(prefsPatchSchema({ filesAtOnce: {} })).toEqual({ filesAtOnce: {} })
		expect(prefsPatchSchema({ filesAtOnce: { sync: 6, transfers: 100 } })).toEqual({ filesAtOnce: { sync: 6, transfers: 100 } })
		expect(prefsPatchSchema({ filesAtOnce: { sync: 0 } })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ filesAtOnce: { sync: 101 } })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ filesAtOnce: { sync: 1.5 } })).toBeInstanceOf(type.errors)
		expect(prefsPatchSchema({ filesAtOnce: { transfers: 1, extra: 1 } })).toBeInstanceOf(type.errors)
	})

	it("resolves each card's cap: the override, else the preset's own, custom on Auto 3", () => {
		const prefs = { ...DEFAULT_PREFS, speed, filesAtOnce: { sync: 10 } }

		expect(nativeSpeedOf(prefs).filesAtOnce).toEqual({ sync: 10, transfers: 0 })
		expect(nativeSpeedOf({ ...prefs, filesAtOnce: { sync: 77, transfers: 100 } }).filesAtOnce).toEqual({ sync: 77, transfers: 100 })
		expect(transfersFilesAtOnce(prefs)).toBe(0)
		expect(transfersFilesAtOnce({ ...prefs, filesAtOnce: { transfers: 1 } })).toBe(1)
		expect(transfersFilesAtOnce({ ...prefs, speed: { ...speed, transfers: { ...speed.transfers, preset: "custom" } } })).toBe(3)
		expect(transfersFilesAtOnce(DEFAULT_PREFS)).toBe(3)
	})

	it("persists a set override", async () => {
		const file = memoryFile()
		const store = await loadPrefs(file, vi.fn())

		await expect(store.set({ filesAtOnce: { transfers: 2 } })).resolves.toEqual({ ...DEFAULT_PREFS, filesAtOnce: { transfers: 2 } })
		expect(parsePrefs(file.text())).toEqual({ ...DEFAULT_PREFS, filesAtOnce: { transfers: 2 } })
	})
})

describe("loadPrefs", () => {
	it("serves the stored prefs and persists a set", async () => {
		const file = memoryFile(Buffer.from(JSON.stringify({ startMinimized: true })))
		const store = await loadPrefs(file, vi.fn())

		expect(store.get().startMinimized).toBe(true)
		await expect(store.set({ minimizeToTray: true })).resolves.toEqual({ ...DEFAULT_PREFS, startMinimized: true, minimizeToTray: true })
		expect(JSON.parse(file.text() ?? "")).toEqual(store.get())
	})

	it("setDownloadDirectory stores an absolute path", async () => {
		const file = memoryFile()
		const store = await loadPrefs(file, vi.fn())
		const directory = path.resolve("downloads")

		await expect(store.setDownloadDirectory(directory)).resolves.toEqual({ ...DEFAULT_PREFS, downloadDirectory: directory })
		expect(JSON.parse(file.text() ?? "")).toEqual(store.get())
		await expect(store.setDownloadDirectory("relative")).rejects.toThrow("invalid download directory")
		expect(store.get().downloadDirectory).toBe(directory)
		await expect(store.setDownloadDirectory(null)).resolves.toEqual(DEFAULT_PREFS)
	})

	it("uses the defaults when the file cannot be read", async () => {
		const warn = vi.fn()
		const store = await loadPrefs({ ...memoryFile(), read: () => Promise.reject(new Error("EACCES")) }, warn)

		expect(store.get()).toEqual(DEFAULT_PREFS)
		expect(warn).toHaveBeenCalledOnce()
	})

	it("adopts a file that failed its startup read once it reads, before the first set", async () => {
		const file = memoryFile(Buffer.from(JSON.stringify({ startMinimized: true })))
		const read = file.read
		const setAside = vi.fn(() => Promise.resolve())
		let failures = 1
		const store = await loadPrefs(
			{ ...file, read: () => (failures-- > 0 ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : read()), setAside },
			vi.fn()
		)

		expect(store.get()).toEqual(DEFAULT_PREFS)
		await store.set({ minimizeToTray: true })

		expect(JSON.parse(file.text() ?? "")).toEqual({ ...DEFAULT_PREFS, startMinimized: true, minimizeToTray: true })
		expect(setAside).not.toHaveBeenCalled()
	})

	it("sets a file that stays unreadable aside before the first set, and goes on from the defaults", async () => {
		const file = memoryFile(Buffer.from(JSON.stringify({ startMinimized: true })))
		const setAside = vi.fn(() => Promise.resolve())
		const store = await loadPrefs(
			{ ...file, read: () => Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })), setAside },
			vi.fn()
		)

		await store.set({ minimizeToTray: true })
		await store.set({ chatNotifications: false })

		expect(setAside).toHaveBeenCalledOnce()
		expect(store.get()).toEqual({ ...DEFAULT_PREFS, minimizeToTray: true, chatNotifications: false })
	})

	it("keeps the prefs unchanged when a write fails, and runs later writes", async () => {
		const file = memoryFile()
		const store = await loadPrefs({ ...file, write: () => Promise.reject(new Error("ENOSPC")) }, vi.fn())

		await expect(store.set({ chatNotifications: false })).rejects.toThrow("ENOSPC")
		expect(store.get()).toEqual(DEFAULT_PREFS)
	})

	it("applies concurrent sets in order", async () => {
		const file = memoryFile()
		const store = await loadPrefs(file, vi.fn())

		await Promise.all([store.set({ minimizeToTray: true }), store.set({ startMinimized: true })])

		expect(store.get()).toMatchObject({ minimizeToTray: true, startMinimized: true })
		expect(JSON.parse(file.text() ?? "")).toEqual(store.get())
	})
})
