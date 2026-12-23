import { vi, describe, it, expect, beforeEach } from "vitest"

vi.mock("@/lib/cache", () => ({
	default: {
		rootUuid: null
	}
}))

import cache from "@/lib/cache"
import {
	applyScopedPreference,
	getPerDirectoryKey,
	getScopedPreference,
	type ScopedPreferences
} from "@/features/drive/driveScopedPreference"
import type { DrivePath } from "@/hooks/useDrivePath"

const path = (type: DrivePath["type"], uuid: string | null = null): DrivePath => ({ type, uuid }) as DrivePath

function perDirectory(entries: Record<string, string>): ScopedPreferences<string> {
	return { mode: "perDirectory", global: "global", perDirectory: entries }
}

beforeEach(() => {
	cache.rootUuid = "root"
})

describe("applyScopedPreference", () => {
	it("writes the global value in global mode and leaves perDirectory untouched", () => {
		const prev: ScopedPreferences<string> = { mode: "global", global: "a", perDirectory: { "drive:x": "b" } }

		expect(applyScopedPreference(prev, "drive:y", "c")).toEqual({ mode: "global", global: "c", perDirectory: { "drive:x": "b" } })
	})

	it("writes only the keyed entry in perDirectory mode", () => {
		const prev: ScopedPreferences<string> = { mode: "perDirectory", global: "a", perDirectory: { "drive:x": "b" } }
		const next = applyScopedPreference(prev, "drive:y", "c")

		expect(next).toEqual({ mode: "perDirectory", global: "a", perDirectory: { "drive:x": "b", "drive:y": "c" } })
		expect(prev.perDirectory).toEqual({ "drive:x": "b" })
	})
})

describe("the drive root's entry", () => {
	it.each([
		[null, "root"],
		["root", null]
	])("a preference set with uuid %s is read with uuid %s", (writtenWith, readWith) => {
		const prefs = applyScopedPreference(perDirectory({}), getPerDirectoryKey(path("drive", writtenWith)), "a")

		expect(prefs.perDirectory).toEqual({ "drive:root": "a" })
		expect(getScopedPreference(prefs, path("drive", readWith))).toBe("a")
	})

	it.each([null, "root"])("an entry stored without a uuid is still read with uuid %s", uuid => {
		expect(getScopedPreference(perDirectory({ "drive:": "old" }), path("drive", uuid))).toBe("old")
	})

	it.each([null, "root"])("the root uuid's entry wins over the one without a uuid (uuid %s)", uuid => {
		expect(getScopedPreference(perDirectory({ "drive:": "old", "drive:root": "new" }), path("drive", uuid))).toBe("new")
	})

	it("keeps the key without a uuid while the root is unknown", () => {
		cache.rootUuid = null

		expect(getPerDirectoryKey(path("drive"))).toBe("drive:")
		expect(getScopedPreference(perDirectory({ "drive:": "old" }), path("drive"))).toBe("old")
	})

	it("other directories and other views keep their keys and don't read the root's entry", () => {
		const prefs = perDirectory({ "drive:": "old", "drive:root": "new" })

		expect(getPerDirectoryKey(path("drive", "dir"))).toBe("drive:dir")
		expect(getScopedPreference(prefs, path("drive", "dir"))).toBeUndefined()

		for (const type of ["favorites", "links", "sharedIn", "sharedOut", "offline", "trash"] as const) {
			expect(getPerDirectoryKey(path(type))).toBe(`${type}:`)
			expect(getScopedPreference(prefs, path(type))).toBeUndefined()
		}
	})
})
