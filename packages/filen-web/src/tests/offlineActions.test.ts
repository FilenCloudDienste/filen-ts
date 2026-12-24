// What the item and bulk menus mark for the desktop app's offline store, and how a mark's failure shows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import { DESKTOP_CALL_IDS_MAX, type DesktopOfflineMarkItem } from "@filen/shared/desktop"
import { stringifyEnvelope } from "@filen/shared/session"
import type { UuidStr } from "@filen/sdk-rs"

const mocks = vi.hoisted(() => ({
	mark: vi.fn(),
	unmark: vi.fn(),
	retry: vi.fn(),
	toastError: vi.fn(),
	marks: { files: new Set<string>(), directories: new Set<string>(), roots: new Set<string>() },
	getFile: vi.fn(),
	getDirectory: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getFile: mocks.getFile, getDirectory: mocks.getDirectory } }))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn(), dismiss: vi.fn() } }))
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ offline: { mark: mocks.mark, unmark: mocks.unmark, retry: mocks.retry } }) }))
vi.mock("@/features/offline/lib/offlineStore", () => ({ offlineMarks: () => mocks.marks }))

import "@/lib/i18n"
import { queryClient } from "@/queries/client"
import { narrowItem, toAnyDirWithContext, type DriveItem } from "@/features/drive/lib/item"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import {
	markOffline,
	offersOfflineMark,
	offlineMarkItemOf,
	offlineMarkLookup,
	offlineMarkState,
	retryOffline,
	runOfflineAction,
	unmarkOffline
} from "@/features/offline/lib/offlineActions"
import { sdkDirOf } from "@/features/transfers/lib/nativeTransfers.logic"
import {
	linkedFileItem,
	mockDir,
	mockDirItem,
	mockFile,
	mockFileItem,
	mockSharedFile,
	mockSharedRootDir,
	sharerRole
} from "@/tests/fixtures/sdk"

const ROOT_UUID = "a0000000-0000-0000-0000-000000000000" as UuidStr
const NESTED_UUID = "b0000000-0000-0000-0000-000000000000" as UuidStr

function sharedRootDir(): Extract<DriveItem, { type: "sharedRootDirectory" }> {
	const item = narrowItem(mockSharedRootDir({ inner: { ...mockSharedRootDir().inner, uuid: ROOT_UUID } }))

	if (item.type !== "sharedRootDirectory") {
		throw new Error("fixture")
	}

	return item
}

function sharedDir(sharingRole = sharerRole(42, "sharer@filen.io")): Extract<DriveItem, { type: "sharedDirectory" }> {
	const item = narrowItem({ inner: mockDir({ uuid: NESTED_UUID, parent: ROOT_UUID }), sharedTag: true, sharingRole })

	if (item.type !== "sharedDirectory") {
		throw new Error("fixture")
	}

	return item
}

function sharedFile(parent: UuidStr): DriveItem {
	return narrowItem({
		...mockFile({ uuid: "c0000000-0000-0000-0000-000000000000", parent }),
		sharingRole: sharerRole(42, "sharer@filen.io")
	})
}

function variants(mark: DesktopOfflineMarkItem | null): [string, string | null] | null {
	return mark === null ? null : [mark.ref.variant, mark.parent?.variant ?? null]
}

function EMPTY(): { files: Set<string>; directories: Set<string>; roots: Set<string> } {
	return { files: new Set(), directories: new Set(), roots: new Set() }
}

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.clear()
	mocks.marks = { files: new Set(), directories: new Set(), roots: new Set() }
	mocks.mark.mockResolvedValue({ ok: true, value: { status: "started", ids: ["t"] } })
	mocks.unmark.mockResolvedValue({ ok: true, value: null })
})

afterEach(() => {
	onlineManager.setOnline(true)
})

describe("offlineMarkItemOf", () => {
	it("mark items carry the variant the host accepts", () => {
		const file = mockFileItem()
		const dir = mockDirItem()

		expect(offlineMarkItemOf(file, "drive")).toMatchObject({ uuid: file.data.uuid, kind: "file", name: "report.pdf", parent: null })
		expect(variants(offlineMarkItemOf(file, "drive"))).toEqual(["AnyFile.File", null])
		expect(variants(offlineMarkItemOf(dir, "links"))).toEqual(["AnyDirWithContext.Normal.Dir", null])
		expect(variants(offlineMarkItemOf(narrowItem(mockSharedFile()), "sharedIn"))).toEqual(["AnyFile.Shared", null])
		expect(variants(offlineMarkItemOf(sharedDir(), "sharedIn"))).toEqual(["AnyDirWithContext.Shared.Dir", null])
		expect(variants(offlineMarkItemOf(sharedRootDir(), "sharedIn"))).toEqual(["AnyDirWithContext.Shared.Root", null])
		expect(offlineMarkItemOf(mockFileItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).toBeNull()
		expect(offlineMarkItemOf(mockDirItem({ meta: { type: "encrypted", data: "ciphertext" } }), "drive")).toBeNull()
		// A linked embed (a chat's file link) and a nested shared directory without its role are never marked.
		expect(offlineMarkItemOf(linkedFileItem("a.bin"), "drive")).toBeNull()
		const roleless = sharedDir()

		delete roleless.data.sharingRole
		expect(offlineMarkItemOf(roleless, "sharedIn")).toBeNull()
	})

	it("a file inside a shared directory carries its cached parent's share context", () => {
		const root = sharedRootDir()
		const nested = sharedDir()

		queryClient.setQueryData(driveListingQueryKey({ variant: "sharedIn", uuid: null }), [root])
		queryClient.setQueryData(driveListingQueryKey({ variant: "sharedIn", uuid: ROOT_UUID }), [nested])

		expect(offlineMarkItemOf(sharedFile(ROOT_UUID), "sharedIn")?.parent).toEqual({
			variant: "AnyDirWithContext.Shared.Root",
			value: stringifyEnvelope(toAnyDirWithContext(root))
		})
		expect(offlineMarkItemOf(sharedFile(NESTED_UUID), "sharedIn")).toMatchObject({
			ref: { variant: "AnyFile.File" },
			parent: { variant: "AnyDirWithContext.Shared.Dir", value: stringifyEnvelope(toAnyDirWithContext(nested)) }
		})
	})

	it("a file inside a shared directory without a cached parent is not offered", () => {
		// Shared by me holds the same uuid: only a Shared with me listing gives the share context.
		queryClient.setQueryData(driveListingQueryKey({ variant: "sharedOut", uuid: null }), [sharedRootDir()])

		expect(offlineMarkItemOf(sharedFile(ROOT_UUID), "sharedIn")).toBeNull()
		expect(offlineMarkItemOf(sharedFile(NESTED_UUID), "sharedIn")).toBeNull()
	})

	it("a nested Shared by me item is the user's own, marked as such with no parent", () => {
		const dir = sharedDir()
		const file = sharedFile(NESTED_UUID)

		expect(offlineMarkItemOf(dir, "sharedOut")).toEqual({
			uuid: NESTED_UUID,
			kind: "directory",
			ref: { variant: "AnyDirWithContext.Normal.Dir", value: stringifyEnvelope(sdkDirOf(dir.data)) },
			name: "Documents",
			size: 0,
			parent: null
		})
		expect(variants(offlineMarkItemOf(file, "sharedOut"))).toEqual(["AnyFile.File", null])
		expect(offersOfflineMark(file, "sharedOut", EMPTY(), offlineMarkLookup())).toBe(true)
	})

	it("a Shared by me root is marked as the own item a cached listing holds, else offered on its type alone", () => {
		const root = sharedRootDir()
		const own = mockDirItem({ uuid: ROOT_UUID })

		expect(offlineMarkItemOf(root, "sharedOut")).toBeNull()
		expect(offersOfflineMark(root, "sharedOut", EMPTY(), offlineMarkLookup())).toBe(true)

		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: null }), [own])

		expect(offlineMarkItemOf(root, "sharedOut")).toEqual(offlineMarkItemOf(own, "drive"))
		expect(variants(offlineMarkItemOf(root, "sharedOut"))).toEqual(["AnyDirWithContext.Normal.Dir", null])
	})

	it("a Shared by me root file inside a marked tree is not offered again", () => {
		const markedDir = mockDirItem({ uuid: NESTED_UUID })
		const rootFile = narrowItem(mockSharedFile({ uuid: "c0000000-0000-0000-0000-000000000000" }))
		const marks = { files: new Set<string>(), directories: new Set([NESTED_UUID]), roots: new Set([NESTED_UUID]) }

		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: NESTED_UUID }), [
			mockFileItem({ uuid: "c0000000-0000-0000-0000-000000000000", parent: markedDir.data.uuid })
		])

		expect(offersOfflineMark(rootFile, "sharedOut", marks, offlineMarkLookup())).toBe(false)
	})

	it("10 000 files of one uncached shared directory read the cache once", () => {
		const files = Array.from({ length: 10_000 }, (_, index) =>
			narrowItem({
				...mockFile({
					uuid: `c${index.toString(16).padStart(7, "0")}-0000-0000-0000-000000000000` as UuidStr,
					parent: NESTED_UUID
				}),
				sharingRole: sharerRole(42, "sharer@filen.io")
			})
		)
		const read = vi.spyOn(queryClient, "getQueriesData")
		const lookup = offlineMarkLookup()

		for (let i = 0; i < 20; i++) {
			queryClient.setQueryData(
				driveListingQueryKey({ variant: "sharedIn", uuid: `d000000${i.toString(16)}-0000-0000-0000-000000000000` }),
				[sharedRootDir()]
			)
		}

		expect(files.some(item => offersOfflineMark(item, "sharedIn", EMPTY(), lookup))).toBe(false)
		expect(read).toHaveBeenCalledOnce()
		read.mockRestore()
	})
})

describe("offlineMarkState", () => {
	it("tells a marked item, one inside a marked tree and a free one apart", () => {
		const dir = mockDirItem()
		const child = mockFileItem({ parent: dir.data.uuid })
		const marks = { files: new Set<string>(), directories: new Set([dir.data.uuid]), roots: new Set([dir.data.uuid]) }

		expect(offlineMarkState(dir, marks)).toBe("root")
		expect(offlineMarkState(child, marks)).toBe("inside")
		expect(offlineMarkState(mockFileItem(), marks)).toBe("free")
	})
})

describe("markOffline / unmarkOffline", () => {
	it("marks only the free items, each with its uuid", async () => {
		const free = mockFileItem({ uuid: "d0000000-0000-0000-0000-000000000000" })
		const marked = mockDirItem({ uuid: "e0000000-0000-0000-0000-000000000000" })
		const inside = mockFileItem({ uuid: "f0000000-0000-0000-0000-000000000000", parent: marked.data.uuid })

		mocks.marks.roots.add(marked.data.uuid)
		mocks.marks.directories.add(marked.data.uuid)
		await markOffline([free, marked, inside], "drive")

		expect(mocks.mark).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ uuid: free.data.uuid, kind: "file" })])
	})

	it("the menus' entries mark the free items and unmark only the marked ones", async () => {
		const root = mockDirItem({ uuid: "e0000000-0000-0000-0000-000000000000" })
		const free = mockFileItem({ uuid: "d0000000-0000-0000-0000-000000000000" })

		mocks.marks.roots.add(root.data.uuid)
		mocks.marks.directories.add(root.data.uuid)
		runOfflineAction("removeOffline", [root, free], "drive")
		runOfflineAction("makeOffline", [root, free], "drive")
		await vi.waitFor(() => {
			expect(mocks.mark).toHaveBeenCalledOnce()
		})

		expect(mocks.unmark).toHaveBeenCalledExactlyOnceWith([root.data.uuid])
		expect(mocks.mark).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ uuid: free.data.uuid })])
	})

	it("a Shared by me root no listing holds is resolved by one request, and skipped when it lies in a marked tree", async () => {
		const rootFile = narrowItem(mockSharedFile({ uuid: "c0000000-0000-0000-0000-000000000000" }))
		const own = mockFile({ uuid: "c0000000-0000-0000-0000-000000000000", parent: NESTED_UUID })

		mocks.getFile.mockResolvedValue(own)
		mocks.getDirectory.mockResolvedValue(mockDir({ uuid: ROOT_UUID }))
		await markOffline([rootFile, sharedRootDir()], "sharedOut")

		expect(mocks.getFile).toHaveBeenCalledExactlyOnceWith(own.uuid)
		expect(mocks.getDirectory).toHaveBeenCalledExactlyOnceWith(ROOT_UUID)
		expect(mocks.mark).toHaveBeenCalledOnce()
		expect((mocks.mark.mock.calls[0]?.[0] as DesktopOfflineMarkItem[]).map(mark => [mark.uuid, ...(variants(mark) ?? [])])).toEqual([
			[own.uuid, "AnyFile.File", null],
			[ROOT_UUID, "AnyDirWithContext.Normal.Dir", null]
		])

		vi.clearAllMocks()
		mocks.marks.directories.add(NESTED_UUID)
		await markOffline([rootFile], "sharedOut")

		expect(mocks.getFile).toHaveBeenCalledOnce()
		expect(mocks.mark).not.toHaveBeenCalled()
	})

	it("several uncached Shared by me roots are asked for together, and a deleted one is named", async () => {
		const rootFile = narrowItem(mockSharedFile({ uuid: "c0000000-0000-0000-0000-000000000000" }))
		const own = mockFile({ uuid: "c0000000-0000-0000-0000-000000000000", parent: NESTED_UUID })
		let resolveFile: (file: typeof own) => void = () => undefined

		mocks.getFile.mockReturnValue(
			new Promise(resolve => {
				resolveFile = resolve
			})
		)
		mocks.getDirectory.mockResolvedValue(undefined)

		const done = markOffline([rootFile, sharedRootDir()], "sharedOut")

		// The directory is asked for before the file's answer came back.
		await vi.waitFor(() => {
			expect(mocks.getDirectory).toHaveBeenCalledOnce()
		})
		resolveFile(own)
		await done

		expect((mocks.mark.mock.calls[0]?.[0] as DesktopOfflineMarkItem[]).map(mark => mark.uuid)).toEqual([own.uuid])
		expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("is no longer in your drive"))
	})

	it("the own-row lookup follows a listing's new rows", () => {
		const key = driveListingQueryKey({ variant: "drive", uuid: null })
		const dir = mockDirItem({ uuid: "f0000000-0000-0000-0000-000000000000" })

		queryClient.setQueryData(key, [])
		expect(offlineMarkLookup().ownRow(dir.data.uuid)).toBeUndefined()
		queryClient.setQueryData(key, [dir])
		expect(offlineMarkLookup().ownRow(dir.data.uuid)).toBe(dir)
		queryClient.removeQueries({ queryKey: key })
	})

	it("a failed mark shows its error", async () => {
		mocks.mark.mockResolvedValue({ ok: false, error: { code: "localFull" } })
		await markOffline([mockFileItem()], "drive")

		expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith("The disk is full.", expect.anything())
	})

	it("a mark refuses offline and asks nothing of the store", async () => {
		onlineManager.setOnline(false)
		await markOffline([mockFileItem()], "drive")

		expect(mocks.mark).not.toHaveBeenCalled()
		expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith("Unavailable while offline")
	})

	it("more items than one call takes are removed or re-checked in several, up to the first failure", async () => {
		const uuids = Array.from({ length: 2 * DESKTOP_CALL_IDS_MAX + 1 }, (_, n) => String(n))
		const parts = [
			uuids.slice(0, DESKTOP_CALL_IDS_MAX),
			uuids.slice(DESKTOP_CALL_IDS_MAX, 2 * DESKTOP_CALL_IDS_MAX),
			uuids.slice(2 * DESKTOP_CALL_IDS_MAX)
		]

		await unmarkOffline(uuids)

		expect(mocks.unmark.mock.calls).toEqual(parts.map(part => [part]))
		expect(mocks.toastError).not.toHaveBeenCalled()

		mocks.retry.mockResolvedValueOnce({ ok: true, value: null }).mockResolvedValue({ ok: false, error: { code: "localFull" } })
		await retryOffline(uuids)

		expect(mocks.retry.mock.calls).toEqual(parts.slice(0, 2).map(part => [part]))
		expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith("The disk is full.", expect.anything())
	})

	it("a removal runs offline and shows its failure", async () => {
		onlineManager.setOnline(false)
		await unmarkOffline(["u"])

		expect(mocks.unmark).toHaveBeenCalledExactlyOnceWith(["u"])

		mocks.unmark.mockRejectedValue(new Error("host gone"))
		await unmarkOffline(["u"])

		expect(mocks.toastError).toHaveBeenCalledOnce()
	})
})
