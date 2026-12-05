import { describe, expect, it, vi } from "vitest"
import type { Dir, ParentUuid } from "@filen/sdk-rs"
import { resolveDirectoryRoute } from "@/features/drive/lib/directoryRoute"
import { testUuid } from "@/tests/support/uuid"

// A My Drive route's uuid chain against the directories it names: as it is (from the root, or starting below it as a
// directory opened from search does), corrected where a link broke, in the trash (itself, or a directory above it), or
// gone. The chain's own directories are asked for in one round; above it only `above` is.

const ROOT = testUuid("root")

function dir(label: string, parent: ParentUuid): Dir {
	return {
		uuid: testUuid(label),
		parent,
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name: label } }
	}
}

function lookupIn(dirs: readonly Dir[]) {
	const byUuid = new Map<string, Dir>(dirs.map(entry => [entry.uuid, entry]))

	return vi.fn((uuid: string) => Promise.resolve(byUuid.get(uuid)))
}

// `known` answers the chain's own directories; `cached` the ones above it.
function lookups(known: readonly Dir[], cached: readonly Dir[] = []) {
	return { lookup: lookupIn(known), above: lookupIn(cached) }
}

const a = dir("a", ROOT)
const b = dir("b", testUuid("a"))
const c = dir("c", testUuid("b"))

describe("resolveDirectoryRoute", () => {
	it("holds for the chain the directories make from the root, in one round of lookups", async () => {
		const deps = lookups([a, b, c])

		expect(await resolveDirectoryRoute([a.uuid, b.uuid, c.uuid], ROOT, deps)).toEqual({ kind: "ok" })
		expect(deps.lookup).toHaveBeenCalledTimes(3)
		expect(deps.above).not.toHaveBeenCalled()
	})

	it("has nothing to check at the root", async () => {
		const deps = lookups([])

		expect(await resolveDirectoryRoute([], ROOT, deps)).toEqual({ kind: "ok" })
		expect(deps.lookup).not.toHaveBeenCalled()
	})

	it("keeps a chain that starts below the root, whatever is known above it", async () => {
		expect(await resolveDirectoryRoute([c.uuid], ROOT, lookups([c]))).toEqual({ kind: "ok" })
		expect(await resolveDirectoryRoute([b.uuid, c.uuid], ROOT, lookups([b, c], [a]))).toEqual({ kind: "ok" })
	})

	it("corrects a broken link to the chain the directories make, as far as it is known", async () => {
		const stale = [testUuid("elsewhere"), c.uuid]

		expect(await resolveDirectoryRoute(stale, ROOT, lookups([c], [a, b]))).toEqual({ kind: "moved", path: [a.uuid, b.uuid, c.uuid] })
		expect(await resolveDirectoryRoute(stale, ROOT, lookups([c]))).toEqual({ kind: "moved", path: [c.uuid] })
		// A directory of the chain that exists, but not where the chain says.
		expect(await resolveDirectoryRoute([a.uuid, c.uuid], ROOT, lookups([a, c]))).toEqual({ kind: "moved", path: [c.uuid] })
	})

	it("names the trashed directory: itself, or the topmost trashed one holding it", async () => {
		// The server answers a directory inside a trashed one as trashed too, naming its holder in trashedFrom.
		const trashedA = { ...dir("a", "trash"), trashedFrom: ROOT }
		const insideB = { ...dir("b", "trash"), trashedFrom: trashedA.uuid }
		const insideC = { ...dir("c", "trash"), trashedFrom: insideB.uuid }

		expect(await resolveDirectoryRoute([trashedA.uuid], ROOT, lookups([trashedA]))).toEqual({ kind: "trashed", dir: trashedA })
		expect(
			await resolveDirectoryRoute([trashedA.uuid, insideB.uuid, insideC.uuid], ROOT, lookups([trashedA, insideB, insideC]))
		).toEqual({
			kind: "trashed",
			dir: trashedA
		})
		// Opened as a chain of its own (from search): the holders are asked for as well.
		expect(await resolveDirectoryRoute([insideC.uuid], ROOT, lookups([trashedA, insideB, insideC]))).toEqual({
			kind: "trashed",
			dir: trashedA
		})
	})

	it("restores only the directory itself when what held it is not in the trash", async () => {
		const trashedC = { ...dir("c", "trash"), trashedFrom: b.uuid }

		expect(await resolveDirectoryRoute([a.uuid, b.uuid, trashedC.uuid], ROOT, lookups([a, b, trashedC]))).toEqual({
			kind: "trashed",
			dir: trashedC
		})
	})

	it("finds a trashed directory above the chain among what is known", async () => {
		expect(await resolveDirectoryRoute([c.uuid], ROOT, lookups([c], [b, dir("a", "trash")]))).toEqual({
			kind: "trashed",
			dir: dir("a", "trash")
		})
	})

	it("is gone when the directory itself no longer exists", async () => {
		expect(await resolveDirectoryRoute([a.uuid, testUuid("gone")], ROOT, lookups([a]))).toEqual({ kind: "missing" })
	})

	it("ends a cycle above the chain instead of walking it forever", async () => {
		const x = dir("x", testUuid("y"))
		const y = dir("y", testUuid("x"))

		expect(await resolveDirectoryRoute([x.uuid], ROOT, lookups([x], [x, y]))).toEqual({ kind: "ok" })
	})

	it("does not list a directory under a flat view's parent marker", async () => {
		expect(await resolveDirectoryRoute([testUuid("odd")], ROOT, lookups([dir("odd", "recents")]))).toEqual({ kind: "missing" })
	})
})
