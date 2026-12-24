import { beforeEach, describe, expect, it } from "vitest"
// Whole-statement `import type` (not the usual inline `type` keyword — see queries/drive.ts): the
// inline form doesn't reliably elide under vitest for this package, and a non-elided import drags
// in the wasm-bindgen worker glue (references `self`, undefined under Node).
import type { UuidStr, SharedRootDir, SharingRole } from "@filen/sdk-rs"
import {
	applyDirectoryEvent,
	cacheDirs,
	cacheFoundDir,
	cachedAncestors,
	cacheSharedDirContext,
	classifyUnderRoot,
	clearDirectoryCache,
	evictDirs,
	getCachedDir,
	getCachedName,
	getSharedDirContext,
	isFoundDir,
	isOutsideRoot,
	markNamesUnverified
} from "@/features/drive/lib/cache"
import { testUuid } from "@/tests/support/uuid"
import { hexUuid } from "@/tests/support/videoDrive"
import { mockDir, sharerRole } from "@/tests/fixtures/sdk"

// Every test starts from an empty cache — this doubles as coverage for clearDirectoryCache itself
// rather than reaching for vi.resetModules() (the module has no import-time side effects to reset
// around, unlike keymap/registry.ts's async overrides load).
beforeEach(() => {
	clearDirectoryCache()
})

describe("directory cache", () => {
	it("returns undefined for a uuid that was never cached", () => {
		expect(getCachedDir(testUuid("missing"))).toBeUndefined()
		expect(getCachedName(testUuid("missing"))).toBeUndefined()
	})

	it("caches a dir and its decrypted name from a single cacheDirs call", () => {
		const uuid = testUuid("a")
		cacheDirs([mockDir({ uuid, meta: { type: "decoded", data: { name: "Photos" } } })])

		expect(getCachedDir(uuid)).toEqual(expect.objectContaining({ uuid, meta: { type: "decoded", data: { name: "Photos" } } }))
		expect(getCachedName(uuid)).toBe("Photos")
	})

	it("caches every dir from one listing in a single call", () => {
		const uuidA = testUuid("a")
		const uuidB = testUuid("b")
		cacheDirs([mockDir({ uuid: uuidA }), mockDir({ uuid: uuidB, meta: { type: "decoded", data: { name: "Videos" } } })])

		expect(getCachedDir(uuidA)).toBeDefined()
		expect(getCachedDir(uuidB)).toBeDefined()
		expect(getCachedName(uuidA)).toBe("Documents")
		expect(getCachedName(uuidB)).toBe("Videos")
	})

	it("cacheDirs([]) is a safe no-op", () => {
		expect(() => {
			cacheDirs([])
		}).not.toThrow()
	})

	it("re-caching the same uuid overwrites the stale dir and name (e.g. a rename)", () => {
		const uuid = testUuid("a")
		cacheDirs([mockDir({ uuid, meta: { type: "decoded", data: { name: "Old" } } })])
		cacheDirs([mockDir({ uuid, timestamp: 1_800_000_000_000n, meta: { type: "decoded", data: { name: "New" } } })])

		expect(getCachedName(uuid)).toBe("New")
		expect(getCachedDir(uuid)?.timestamp).toBe(1_800_000_000_000n)
	})

	it("caches the Dir even when its meta is undecryptable, without clobbering an earlier known name", () => {
		const uuid = testUuid("a")
		cacheDirs([mockDir({ uuid, meta: { type: "decoded", data: { name: "Known" } } })])
		cacheDirs([mockDir({ uuid, meta: { type: "encrypted", data: "ciphertext" } })])

		expect(getCachedDir(uuid)?.meta.type).toBe("encrypted")
		expect(getCachedName(uuid)).toBe("Known")
	})

	it("never caches a name for a dir whose meta was never decodable", () => {
		const uuid = testUuid("a")
		cacheDirs([mockDir({ uuid, meta: { type: "encrypted", data: "ciphertext" } })])

		expect(getCachedDir(uuid)).toBeDefined()
		expect(getCachedName(uuid)).toBeUndefined()
	})

	it("clearDirectoryCache empties both the dir and name maps", () => {
		const uuid = testUuid("a")
		cacheDirs([mockDir({ uuid })])

		clearDirectoryCache()

		expect(getCachedDir(uuid)).toBeUndefined()
		expect(getCachedName(uuid)).toBeUndefined()
	})
})

describe("evictDirs", () => {
	it("removes a single uuid from both the dir and name maps", () => {
		const uuid = testUuid("a")
		cacheDirs([mockDir({ uuid })])

		evictDirs([uuid])

		expect(getCachedDir(uuid)).toBeUndefined()
		expect(getCachedName(uuid)).toBeUndefined()
	})

	it("evicts a whole batch in one call", () => {
		const uuidA = testUuid("a")
		const uuidB = testUuid("b")
		cacheDirs([mockDir({ uuid: uuidA }), mockDir({ uuid: uuidB, meta: { type: "decoded", data: { name: "Videos" } } })])

		evictDirs([uuidA, uuidB])

		expect(getCachedDir(uuidA)).toBeUndefined()
		expect(getCachedDir(uuidB)).toBeUndefined()
		expect(getCachedName(uuidA)).toBeUndefined()
		expect(getCachedName(uuidB)).toBeUndefined()
	})

	it("leaves every other cached uuid untouched", () => {
		const evicted = testUuid("evicted")
		const kept = testUuid("kept")
		cacheDirs([mockDir({ uuid: evicted }), mockDir({ uuid: kept, meta: { type: "decoded", data: { name: "Kept" } } })])

		evictDirs([evicted])

		expect(getCachedDir(kept)).toBeDefined()
		expect(getCachedName(kept)).toBe("Kept")
	})

	it("evictDirs([]) is a safe no-op", () => {
		const uuid = testUuid("a")
		cacheDirs([mockDir({ uuid })])

		expect(() => {
			evictDirs([])
		}).not.toThrow()
		expect(getCachedDir(uuid)).toBeDefined()
	})

	it("evicting a uuid that was never cached is a safe no-op", () => {
		expect(() => {
			evictDirs([testUuid("never-cached")])
		}).not.toThrow()
	})
})

function mockSharedRootDir(uuid: UuidStr, role: SharingRole): SharedRootDir {
	return {
		inner: { uuid, color: "default", timestamp: 1_700_000_000_000n, meta: { type: "decoded", data: { name: "SharedRoot" } } },
		sharingRole: role,
		writeAccess: true
	}
}

describe("shared-dir context cache", () => {
	it("returns undefined for a uuid that was never cached", () => {
		expect(getSharedDirContext(testUuid("missing"))).toBeUndefined()
	})

	it("stores the dir handle and role, retrievable by uuid", () => {
		const uuid = testUuid("shared")
		const role = sharerRole(42, "sharer@filen.io")
		const dir = mockSharedRootDir(uuid, role)

		cacheSharedDirContext(uuid, { dir, role })

		expect(getSharedDirContext(uuid)).toEqual({ dir, role })
	})

	it("re-caching the same uuid overwrites the stale context", () => {
		const uuid = testUuid("shared")
		const roleA = sharerRole(1, "a@filen.io")
		const roleB = sharerRole(2, "b@filen.io")

		cacheSharedDirContext(uuid, { dir: mockSharedRootDir(uuid, roleA), role: roleA })
		cacheSharedDirContext(uuid, { dir: mockSharedRootDir(uuid, roleB), role: roleB })

		expect(getSharedDirContext(uuid)?.role).toEqual(roleB)
	})

	it("clearDirectoryCache empties the shared-dir context map too (session isolation)", () => {
		const uuid = testUuid("shared")
		const role = sharerRole(42, "sharer@filen.io")
		cacheSharedDirContext(uuid, { dir: mockSharedRootDir(uuid, role), role })

		clearDirectoryCache()

		expect(getSharedDirContext(uuid)).toBeUndefined()
	})
})

describe("classifyUnderRoot", () => {
	// drive root -> photos root -> A -> B, plus C directly under the drive root.
	const DRIVE_ROOT = testUuid("drive-root")
	const PHOTOS_ROOT = testUuid("photos-root")
	const A = testUuid("a")
	const B = testUuid("b")
	const C = testUuid("c")

	function seedTree(): void {
		cacheDirs([
			mockDir({ uuid: PHOTOS_ROOT, parent: DRIVE_ROOT }),
			mockDir({ uuid: A, parent: PHOTOS_ROOT }),
			mockDir({ uuid: B, parent: A }),
			mockDir({ uuid: C, parent: DRIVE_ROOT })
		])
	}

	it("a dir under the root, at any depth, is a member", () => {
		seedTree()

		expect(classifyUnderRoot(A, PHOTOS_ROOT, DRIVE_ROOT)).toBe("member")
		expect(classifyUnderRoot(B, PHOTOS_ROOT, DRIVE_ROOT)).toBe("member")
	})

	it("the root itself is a member, even uncached", () => {
		expect(classifyUnderRoot(PHOTOS_ROOT, PHOTOS_ROOT, DRIVE_ROOT)).toBe("member")
	})

	it("a dir whose cached chain reaches the drive root without passing the root is a non-member", () => {
		seedTree()

		expect(classifyUnderRoot(C, PHOTOS_ROOT, DRIVE_ROOT)).toBe("nonMember")
		expect(classifyUnderRoot(DRIVE_ROOT, PHOTOS_ROOT, DRIVE_ROOT)).toBe("nonMember")
	})

	it("everything is a member when the photos root is the drive root", () => {
		seedTree()

		expect(classifyUnderRoot(C, DRIVE_ROOT, DRIVE_ROOT)).toBe("member")
	})

	it("an uncached dir is unknown", () => {
		seedTree()

		expect(classifyUnderRoot(testUuid("uncached"), PHOTOS_ROOT, DRIVE_ROOT)).toBe("unknown")
	})

	it("an uncached ancestor makes the whole chain unknown", () => {
		const D = testUuid("d")
		cacheDirs([mockDir({ uuid: D, parent: testUuid("uncached") })])

		expect(classifyUnderRoot(D, PHOTOS_ROOT, DRIVE_ROOT)).toBe("unknown")
	})

	it("a trashed dir's pseudo parent is unknown, not outside", () => {
		const D = testUuid("d")
		cacheDirs([mockDir({ uuid: D, parent: "trash" })])

		expect(classifyUnderRoot(D, PHOTOS_ROOT, DRIVE_ROOT)).toBe("unknown")
	})

	it("a cycle left by stale pointers is unknown", () => {
		const D = testUuid("d")
		const E = testUuid("e")
		cacheDirs([mockDir({ uuid: D, parent: E }), mockDir({ uuid: E, parent: D })])

		expect(classifyUnderRoot(D, PHOTOS_ROOT, DRIVE_ROOT)).toBe("unknown")
	})

	it("an evicted ancestor turns a non-member into unknown", () => {
		const D = testUuid("d")
		seedTree()
		cacheDirs([mockDir({ uuid: D, parent: C })])
		evictDirs([C])

		expect(classifyUnderRoot(D, PHOTOS_ROOT, DRIVE_ROOT)).toBe("unknown")
	})

	it("isOutsideRoot holds only when every dir is a proven non-member", () => {
		seedTree()

		expect(isOutsideRoot([C], PHOTOS_ROOT, DRIVE_ROOT)).toBe(true)
		expect(isOutsideRoot([C, B], PHOTOS_ROOT, DRIVE_ROOT)).toBe(false)
		expect(isOutsideRoot([C, testUuid("uncached")], PHOTOS_ROOT, DRIVE_ROOT)).toBe(false)
		expect(isOutsideRoot([], PHOTOS_ROOT, DRIVE_ROOT)).toBe(true)
	})

	it("a trashed directory above the root, or one that may be, is not outside it", () => {
		seedTree()
		cacheDirs([mockDir({ uuid: PHOTOS_ROOT, parent: C })])

		expect(isOutsideRoot([DRIVE_ROOT], PHOTOS_ROOT, DRIVE_ROOT, C)).toBe(false)
		expect(isOutsideRoot([DRIVE_ROOT], PHOTOS_ROOT, DRIVE_ROOT, testUuid("sibling"))).toBe(true)

		evictDirs([C])

		expect(isOutsideRoot([DRIVE_ROOT], PHOTOS_ROOT, DRIVE_ROOT, testUuid("sibling"))).toBe(false)
	})
})

describe("applyDirectoryEvent", () => {
	const DIR = hexUuid()
	const OLD_PARENT = hexUuid()
	const NEW_PARENT = hexUuid()

	it.each(["folderMove", "folderRestore"] as const)("%s replaces a held directory, keeping only its colour", type => {
		cacheDirs([mockDir({ uuid: DIR, parent: "trash", trashedFrom: OLD_PARENT, color: "red" })])

		applyDirectoryEvent({
			type,
			dir: mockDir({ uuid: DIR, parent: NEW_PARENT, color: "default", meta: { type: "decoded", data: { name: "Films" } } })
		})

		expect(getCachedDir(DIR)).toMatchObject({ parent: NEW_PARENT, color: "red" })
		expect(getCachedDir(DIR)).not.toHaveProperty("trashedFrom")
		expect(getCachedName(DIR)).toBe("Films")
	})

	it("keeps a decoded name over one the event couldn't decrypt", () => {
		cacheDirs([mockDir({ uuid: DIR, parent: OLD_PARENT, meta: { type: "decoded", data: { name: "Films" } } })])

		applyDirectoryEvent({ type: "folderMove", dir: mockDir({ uuid: DIR, parent: NEW_PARENT, meta: { type: "encrypted", data: "x" } }) })

		expect(getCachedDir(DIR)).toMatchObject({ parent: NEW_PARENT, meta: { type: "decoded", data: { name: "Films" } } })
	})

	it("caches nothing for a directory it doesn't hold, and moves one known by its parent alone", () => {
		applyDirectoryEvent({ type: "folderMove", dir: mockDir({ uuid: DIR, parent: NEW_PARENT }) })

		expect(getCachedDir(DIR)).toBeUndefined()

		cacheFoundDir(DIR, OLD_PARENT)
		applyDirectoryEvent({ type: "folderMove", dir: mockDir({ uuid: DIR, parent: NEW_PARENT }) })

		expect(getCachedDir(DIR)).toBeUndefined()
		expect(cachedAncestors(DIR)).toEqual([NEW_PARENT])
	})

	it("renames a held directory", () => {
		cacheDirs([mockDir({ uuid: DIR, parent: OLD_PARENT, color: "red" })])

		applyDirectoryEvent({ type: "folderMetadataChanged", uuid: DIR, meta: { type: "decoded", data: { name: "Films" } } })

		expect(getCachedName(DIR)).toBe("Films")
		expect(getCachedDir(DIR)).toMatchObject({ parent: OLD_PARENT, color: "red" })
	})

	it("drops a directory trashed or deleted", () => {
		cacheDirs([mockDir({ uuid: DIR, parent: OLD_PARENT }), mockDir({ uuid: NEW_PARENT })])
		cacheFoundDir(OLD_PARENT, NEW_PARENT)

		applyDirectoryEvent({ type: "folderTrash", uuid: DIR, parent: OLD_PARENT })
		applyDirectoryEvent({ type: "folderDeletedPermanent", uuid: OLD_PARENT })

		expect(getCachedDir(DIR)).toBeUndefined()
		expect(isFoundDir(OLD_PARENT)).toBe(false)
		expect(getCachedDir(NEW_PARENT)).toBeDefined()
	})

	it("a whole-drive delete drops the own directories, not the shared ones", () => {
		cacheDirs([mockDir({ uuid: DIR })])
		cacheFoundDir(OLD_PARENT, DIR)

		const role = sharerRole(42, "sharer@filen.io")

		cacheSharedDirContext(NEW_PARENT, { dir: mockSharedRootDir(NEW_PARENT, role), role })

		applyDirectoryEvent({ type: "deleteAll" })

		expect(getCachedDir(DIR)).toBeUndefined()
		expect(getCachedName(DIR)).toBeUndefined()
		expect(isFoundDir(OLD_PARENT)).toBe(false)
		expect(getSharedDirContext(NEW_PARENT)).toBeDefined()
	})
})

describe("cachedAncestors", () => {
	const DRIVE_ROOT = hexUuid()
	const A = hexUuid()
	const B = hexUuid()

	it("lists the known ancestors nearest first, up to and including the drive root", () => {
		cacheDirs([mockDir({ uuid: B, parent: A }), mockDir({ uuid: A, parent: DRIVE_ROOT })])

		expect(cachedAncestors(B)).toEqual([A, DRIVE_ROOT])
		expect(cachedAncestors(DRIVE_ROOT)).toEqual([])
	})

	it("ends at a trash parent and at a cycle", () => {
		cacheDirs([mockDir({ uuid: B, parent: "trash" })])
		expect(cachedAncestors(B)).toEqual([])

		cacheDirs([mockDir({ uuid: B, parent: A }), mockDir({ uuid: A, parent: B })])
		expect(cachedAncestors(B)).toEqual([A])
	})

	it("doesn't trust a parent cached before events were missed", () => {
		cacheDirs([mockDir({ uuid: B, parent: A }), mockDir({ uuid: A, parent: DRIVE_ROOT })])
		markNamesUnverified()
		expect(cachedAncestors(B)).toEqual([])

		cacheDirs([mockDir({ uuid: B, parent: A })])
		expect(cachedAncestors(B)).toEqual([A])
	})
})
