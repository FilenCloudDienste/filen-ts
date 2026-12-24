import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Contact, Dir, SharedFile, SharedRootDir, SharedRootDirsAndFiles } from "@filen/sdk-rs"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import type { ErrorDTO } from "@/lib/sdk/errors"

// The real sdk client module imports a Vite `?worker`, unresolvable under node vitest — mock it down
// to the ops this file exercises, mirroring driveActions.test.ts's mock boundary.
const { shareDirectory, shareFile, removeSharedItem, listSharedOutRoot } = vi.hoisted(() => ({
	shareDirectory: vi.fn(),
	shareFile: vi.fn(),
	removeSharedItem: vi.fn(),
	listSharedOutRoot: vi.fn<() => Promise<SharedRootDirsAndFiles>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		shareDirectory,
		shareFile,
		removeSharedItem,
		listSharedOutRoot
	}
}))

// A bare, unconfigured QueryClient stands in for the real singleton — same rationale as
// driveActions.test.ts: this helper only needs genuine invalidateQueries mechanics, never the
// production client's OPFS-backed persistence pipeline.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import { driveListingQueryKey, driveListingQueryOptions, listingRowsVerified } from "@/features/drive/queries/drive"
import { shareItems, unshareItems } from "@/features/drive/lib/share/actions"
import type { ShareProgress } from "@/features/drive/lib/share/progress.logic"
import { mockDirItem, mockFileItem, mockSharedFile, mockSharedRootDir, receiverRole } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"

const noop = (): undefined => undefined

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
})

// Returns the raw wasm fixture ALONGSIDE the narrowed item — unshareItems' whole point is that it
// forwards the untouched raw (`shareSource`), never the flattened `data`, so tests need the raw's own
// reference to assert against, not just what narrowItem derived from it.
function sharedRootDirFixture(overrides: Partial<SharedRootDir> = {}): {
	raw: SharedRootDir
	item: Extract<DriveItem, { type: "sharedRootDirectory" }>
} {
	const raw = mockSharedRootDir(overrides)
	const item = narrowItem(raw)

	if (item.type !== "sharedRootDirectory") {
		throw new Error("expected a sharedRootDirectory arm")
	}

	return { raw, item }
}

function sharedRootFileFixture(overrides: Partial<SharedFile> = {}): {
	raw: SharedFile
	item: Extract<DriveItem, { type: "sharedRootFile" }>
} {
	const raw = mockSharedFile(overrides)
	const item = narrowItem(raw)

	if (item.type !== "sharedRootFile") {
		throw new Error("expected a sharedRootFile arm")
	}

	return { raw, item }
}

function mockContact(label: string): Contact {
	return {
		uuid: testUuid(label),
		userId: 1n,
		email: `${label}@example.com`,
		nickName: undefined,
		lastActive: 0n,
		timestamp: 0n,
		publicKey: "pk"
	}
}

// Worker-boundary errors arrive as plain DTOs (the Comlink proxy throws toErrorDTO output) — mirrors
// driveActions.test.ts's sdkDto fixture.
function sdkDto(kind: string): ErrorDTO {
	return { species: "sdk", kind, message: `${kind} message`, label: `${kind} label` }
}

function sharedOutRoot() {
	return driveListingQueryKey({ variant: "sharedOut", uuid: null })
}

function sharedInRoot() {
	return driveListingQueryKey({ variant: "sharedIn", uuid: null })
}

describe("shareItems", () => {
	it("shares N items × M contacts = N×M calls, routing directories to shareDirectory and files to shareFile", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const file = mockFileItem({ uuid: testUuid("f") })
		const alice = mockContact("alice")
		const bob = mockContact("bob")
		const carol = mockContact("carol")
		shareDirectory.mockResolvedValue(undefined)
		shareFile.mockResolvedValue(undefined)

		const outcome = await shareItems([dir, file], [alice, bob, carol], noop)

		expect(outcome.succeeded).toEqual([dir, file])
		expect(outcome.failed).toEqual([])
		// 2 items × 3 contacts: the directory took all three via shareDirectory, the file all three via
		// shareFile.
		expect(shareDirectory).toHaveBeenCalledTimes(3)
		expect(shareFile).toHaveBeenCalledTimes(3)
		for (const contact of [alice, bob, carol]) {
			expect(shareDirectory).toHaveBeenCalledWith(dir.data, contact, expect.any(Function), expect.any(Function))
			expect(shareFile).toHaveBeenCalledWith(file.data, contact)
		}
	})

	it("shares each contact for one item in sequence (no concurrency machinery)", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const contacts = [mockContact("a"), mockContact("b"), mockContact("c")]
		const seen: string[] = []
		const pending: (() => void)[] = []
		// Each call stays open until the test resolves it, so a concurrent rewrite (Promise.all over the
		// contacts) would dispatch the next call while the previous one is still pending.
		shareDirectory.mockImplementation((_dir: Dir, contact: Contact) => {
			seen.push(contact.email)
			const { promise, resolve } = Promise.withResolvers<undefined>()
			pending.push(() => {
				resolve(undefined)
			})
			return promise
		})

		try {
			const sharing = shareItems([dir], contacts, noop)

			for (let call = 1; call <= contacts.length; call++) {
				await vi.waitFor(() => {
					expect(shareDirectory).toHaveBeenCalledTimes(call)
				})
				// Yield a macrotask so any eagerly dispatched next call would have landed by now.
				await new Promise(resolve => setTimeout(resolve, 0))
				expect(shareDirectory).toHaveBeenCalledTimes(call)
				pending[call - 1]?.()
			}

			const outcome = await sharing

			expect(outcome.succeeded).toEqual([dir])
			expect(seen).toEqual(["a@example.com", "b@example.com", "c@example.com"])
		} finally {
			// vi.clearAllMocks keeps implementations; drop the deferred one so it cannot leak into later tests.
			shareDirectory.mockReset()
		}
	})

	it("partial failure: an item whose sibling fails still reports the succeeded one, both correctly split", async () => {
		const ok = mockDirItem({ uuid: testUuid("ok") })
		const bad = mockDirItem({ uuid: testUuid("bad") })
		const contact = mockContact("alice")
		const dto = sdkDto("Forbidden")
		// items.map dispatches synchronously in array order (each callback's first await is its
		// shareDirectory call), so [ok, bad] queues these two outcomes in order — same call-order
		// technique as driveActions.test.ts's moveItems partial-failure test.
		shareDirectory.mockResolvedValueOnce(undefined).mockRejectedValueOnce(dto)

		const outcome = await shareItems([ok, bad], [contact], noop)

		expect(outcome.succeeded).toEqual([ok])
		expect(outcome.failed).toEqual([{ item: bad, error: dto }])
	})

	it("an item fails if ANY of its contacts fails, but every contact is still attempted", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const good = mockContact("good")
		const bad = mockContact("bad")
		const alsoGood = mockContact("also-good")
		const dto = sdkDto("Forbidden")
		// One item, contacts share sequentially (good, then bad, then alsoGood) — bad's rejection is
		// caught per-contact instead of throwing out of the loop, so alsoGood still gets its turn.
		shareDirectory.mockResolvedValueOnce(undefined).mockRejectedValueOnce(dto).mockResolvedValueOnce(undefined)

		const outcome = await shareItems([dir], [good, bad, alsoGood], noop)

		expect(outcome.succeeded).toEqual([])
		expect(outcome.failed).toEqual([{ item: dir, error: dto }])
		// all three contacts were attempted despite bad's mid-list rejection — the item still fails
		// overall, but alsoGood is never stranded behind bad the way it used to be.
		expect(shareDirectory).toHaveBeenCalledTimes(3)
		expect(shareDirectory).toHaveBeenNthCalledWith(1, dir.data, good, expect.any(Function), expect.any(Function))
		expect(shareDirectory).toHaveBeenNthCalledWith(2, dir.data, bad, expect.any(Function), expect.any(Function))
		expect(shareDirectory).toHaveBeenNthCalledWith(3, dir.data, alsoGood, expect.any(Function), expect.any(Function))
	})

	it("keeps the FIRST failing contact's error when multiple contacts fail (LABEL-FIRST)", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const firstBad = mockContact("first-bad")
		const secondBad = mockContact("second-bad")
		const firstDto = sdkDto("Forbidden")
		const secondDto = sdkDto("RateLimited")
		shareDirectory.mockRejectedValueOnce(firstDto).mockRejectedValueOnce(secondDto)

		const outcome = await shareItems([dir], [firstBad, secondBad], noop)

		expect(outcome.succeeded).toEqual([])
		// secondBad is still attempted (both calls fire), but the item's reported error stays pinned to
		// the first rejection rather than being overwritten by the second.
		expect(shareDirectory).toHaveBeenCalledTimes(2)
		expect(outcome.failed).toEqual([{ item: dir, error: firstDto }])
	})

	it("reports the fraction of item-contact pairs done, a directory's pair following its items shared", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const file = mockFileItem({ uuid: testUuid("f") })
		const reports: ShareProgress[] = []
		shareDirectory.mockImplementation(
			(
				_dir: Dir,
				_contact: Contact,
				onBytes: (bytes: number, total: number | undefined) => void,
				onItems: (done: number, total: number) => void
			) => {
				// The listing moves nothing in a run of several pairs.
				onBytes(50, 100)
				onItems(5, 10)

				return Promise.resolve()
			}
		)
		shareFile.mockResolvedValue(undefined)

		await shareItems([dir, file], [mockContact("alice")], progress => {
			reports.push(progress)
		})

		// Two pairs: half of the directory's items is a quarter of the whole, then each settled pair is half.
		expect(reports[0]).toEqual({ kind: "fraction", value: 0.25 })
		expect(reports).toHaveLength(3)
		expect(reports.at(-1)).toEqual({ kind: "fraction", value: 1 })
	})

	it("reports one directory shared with one contact by its own phases", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const reports: ShareProgress[] = []
		shareDirectory.mockImplementation(
			(
				_dir: Dir,
				_contact: Contact,
				onBytes: (bytes: number, total: number | undefined) => void,
				onItems: (done: number, total: number) => void
			) => {
				onBytes(50, 100)
				onItems(0, 2)
				onItems(2, 2)

				return Promise.resolve()
			}
		)

		await shareItems([dir], [mockContact("alice")], progress => {
			reports.push(progress)
		})

		expect(reports).toEqual([
			{ kind: "directory", progress: { phase: "reading", fraction: undefined } },
			{ kind: "directory", progress: { phase: "reading", fraction: 0.5 } },
			{ kind: "directory", progress: { phase: "items", done: 0, total: 2 } },
			{ kind: "directory", progress: { phase: "items", done: 2, total: 2 } }
		])
	})

	it("invalidates the shared-with-others root listing after at least one item succeeds", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")
		shareDirectory.mockResolvedValue(undefined)

		await shareItems([dir], [mockContact("alice")], noop)

		expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: sharedOutRoot() })
	})

	it("invalidates once when a share reached one contact but failed for another, though no item succeeded", async () => {
		const file = mockFileItem({ uuid: testUuid("f") })
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")
		shareFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(sdkDto("Forbidden"))

		const outcome = await shareItems([file], [mockContact("good"), mockContact("bad")], noop)

		expect(outcome.succeeded).toEqual([])
		expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: sharedOutRoot() })
	})

	// Nothing observes it, so the invalidation doesn't restart it, and its result would clear the mark.
	it("a root read under way, which may predate the share, no longer vouches for the listing", async () => {
		const read = Promise.withResolvers<SharedRootDirsAndFiles>()
		listSharedOutRoot.mockReturnValueOnce(read.promise)
		shareFile.mockResolvedValueOnce(undefined)
		const reading = testQueryClient.query(driveListingQueryOptions("sharedOut", null))

		await shareItems([mockFileItem({ uuid: testUuid("f") })], [mockContact("alice")], noop)
		read.resolve({ dirs: [], files: [] })
		await reading

		expect(listingRowsVerified("sharedOut", null)).toBe(false)
	})

	it("does NOT invalidate when every file failed (nothing changed server-side)", async () => {
		const file = mockFileItem({ uuid: testUuid("f") })
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")
		shareFile.mockRejectedValueOnce(sdkDto("Forbidden"))

		const outcome = await shareItems([file], [mockContact("alice")], noop)

		expect(outcome.succeeded).toEqual([])
		expect(invalidateSpy).not.toHaveBeenCalled()
	})

	it("invalidates once when a directory's only share failed: its root row may have been made first", async () => {
		const dir = mockDirItem({ uuid: testUuid("d") })
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")
		shareDirectory.mockRejectedValueOnce(sdkDto("Forbidden"))

		const outcome = await shareItems([dir], [mockContact("alice")], noop)

		expect(outcome.succeeded).toEqual([])
		expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: sharedOutRoot() })
	})

	it("resolves to an empty split on an empty selection without calling the worker or invalidating", async () => {
		const invalidateSpy = vi.spyOn(testQueryClient, "invalidateQueries")

		const outcome = await shareItems([], [mockContact("alice")], noop)

		expect(outcome).toEqual({ succeeded: [], failed: [] })
		expect(shareDirectory).not.toHaveBeenCalled()
		expect(shareFile).not.toHaveBeenCalled()
		expect(invalidateSpy).not.toHaveBeenCalled()
	})
})

describe("unshareItems", () => {
	it("calls removeSharedItem with EXACTLY the retained shareSource raw (same reference) — directory arm", async () => {
		const { raw, item } = sharedRootDirFixture()
		removeSharedItem.mockResolvedValue(undefined)

		await unshareItems([item], "sharedOut")

		expect(removeSharedItem).toHaveBeenCalledExactlyOnceWith(raw)
		expect(removeSharedItem.mock.calls[0]?.[0]).toBe(raw) // same reference, not a reconstruction
		// The flattened `data` is a DIFFERENT shape (no `inner`) — never what crosses to the worker.
		expect(removeSharedItem).not.toHaveBeenCalledWith(item.data)
	})

	it("calls removeSharedItem with EXACTLY the retained shareSource raw (same reference) — file arm", async () => {
		const { raw, item } = sharedRootFileFixture()
		removeSharedItem.mockResolvedValue(undefined)

		await unshareItems([item], "sharedIn")

		expect(removeSharedItem).toHaveBeenCalledExactlyOnceWith(raw)
		expect(removeSharedItem.mock.calls[0]?.[0]).toBe(raw)
		expect(removeSharedItem).not.toHaveBeenCalledWith(item.data)
	})

	it("reports a per-item BulkOutcome across a mixed directory+file selection", async () => {
		// sharedRootDirFixture/sharedRootFileFixture default to distinct uuids (sroot/sfile) — no
		// override needed for these two to coexist.
		const { item: dir } = sharedRootDirFixture()
		const { item: file } = sharedRootFileFixture()
		removeSharedItem.mockResolvedValue(undefined)

		const outcome = await unshareItems([dir, file], "sharedOut")

		expect(outcome.succeeded).toEqual([dir, file])
		expect(outcome.failed).toEqual([])
		expect(removeSharedItem).toHaveBeenCalledTimes(2)
	})

	it("patches the sharedOut ROOT listing (removeByUuid) on success, leaving a sibling row intact", async () => {
		const { item: target } = sharedRootDirFixture()
		const { item: sibling } = sharedRootFileFixture()
		testQueryClient.setQueryData(sharedOutRoot(), [target, sibling])
		removeSharedItem.mockResolvedValue(undefined)

		await unshareItems([target], "sharedOut")

		expect(testQueryClient.getQueryData(sharedOutRoot())).toEqual([sibling])
	})

	it("patches the sharedIn ROOT listing (not sharedOut) when variant is sharedIn", async () => {
		const { item: target } = sharedRootFileFixture({ uuid: testUuid("in-target") })
		testQueryClient.setQueryData(sharedInRoot(), [target])
		removeSharedItem.mockResolvedValue(undefined)

		await unshareItems([target], "sharedIn")

		expect(testQueryClient.getQueryData(sharedInRoot())).toEqual([])
	})

	it("does NOT patch the listing when removeSharedItem rejects", async () => {
		const { item: target } = sharedRootDirFixture()
		testQueryClient.setQueryData(sharedOutRoot(), [target])
		const dto = sdkDto("Forbidden")
		removeSharedItem.mockRejectedValue(dto)

		const outcome = await unshareItems([target], "sharedOut")

		expect(outcome.failed).toEqual([{ item: target, error: dto }])
		expect(testQueryClient.getQueryData(sharedOutRoot())).toEqual([target])
	})

	// The Shared by me root lists an item once per receiver; removing one share leaves the others.
	it("removes only the unshared receiver's row, leaving the item's other receivers' rows", async () => {
		const { item: alice } = sharedRootDirFixture({ sharingRole: receiverRole(1, "alice@filen.io") })
		const { item: bob } = sharedRootDirFixture({ sharingRole: receiverRole(2, "bob@filen.io") })
		testQueryClient.setQueryData(sharedOutRoot(), [alice, bob])
		removeSharedItem.mockResolvedValue(undefined)

		await unshareItems([alice], "sharedOut")

		expect(testQueryClient.getQueryData(sharedOutRoot())).toEqual([bob])
	})

	it("drops the row from a read of the listing under way, which may predate the unshare", async () => {
		const { raw, item: target } = sharedRootDirFixture()
		const { item: sibling } = sharedRootFileFixture()
		let settle: (listing: SharedRootDirsAndFiles) => void = () => undefined
		testQueryClient.setQueryData(sharedOutRoot(), [target, sibling])
		listSharedOutRoot.mockReturnValueOnce(
			new Promise(resolve => {
				settle = resolve
			})
		)
		removeSharedItem.mockResolvedValue(undefined)
		const read = testQueryClient.query({ ...driveListingQueryOptions("sharedOut", null), staleTime: 0 })

		await unshareItems([target], "sharedOut")
		settle({ dirs: [raw], files: [sibling.data.shareSource] })
		await read

		expect(testQueryClient.getQueryData(sharedOutRoot())).toEqual([sibling])
	})

	it("a cache miss (nobody has viewed the listing yet) is a no-op patch, not a conjured empty array", async () => {
		const { item: target } = sharedRootFileFixture({ uuid: testUuid("nocache") })
		removeSharedItem.mockResolvedValue(undefined)

		await unshareItems([target], "sharedOut")

		expect(testQueryClient.getQueryData(sharedOutRoot())).toBeUndefined()
	})

	it("guards against a non-root item (defense-in-depth — the UI never gates one through): the item fails, removeSharedItem is never called", async () => {
		const plainDir = mockDirItem({ uuid: testUuid("plain") })

		const outcome = await unshareItems([plainDir], "sharedOut")

		expect(outcome.succeeded).toEqual([])
		expect(outcome.failed).toHaveLength(1)
		expect(outcome.failed[0]?.item).toBe(plainDir)
		expect(removeSharedItem).not.toHaveBeenCalled()
	})

	it("resolves to an empty split on an empty selection without calling the worker", async () => {
		const outcome = await unshareItems([], "sharedOut")

		expect(outcome).toEqual({ succeeded: [], failed: [] })
		expect(removeSharedItem).not.toHaveBeenCalled()
	})
})
