import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { type TFunction } from "i18next"

const h = vi.hoisted(() => ({
	items: new Map<string, unknown>(),
	dirs: new Map<string, unknown>(),
	cache: { rootUuid: "root" as string | null },
	// What a paste's destination holds, and what the cache holds of its sources, by directory uuid.
	listings: new Map<string, unknown[]>(),
	choose: vi.fn(async (_options: { choices: { value: string }[] }): Promise<string | null> => null)
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
// The root `.filen` guard reads the session cache and prompts natively; none of these items is the root `.filen`.
vi.mock("@/features/drive/dotFilenGuard", () => ({
	confirmDotFilenOperation: vi.fn(async () => true),
	includesRootDotFilen: () => false,
	isRootDotFilenItem: () => false
}))
vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/constants", () => ({ EXPO_IMAGE_SUPPORTED_EXTENSIONS: new Set(), EXPO_VIDEO_SUPPORTED_EXTENSIONS: new Set() }))
vi.mock("@/lib/serializer", () => ({ serialize: (x: unknown) => JSON.stringify(x) }))
// Fixtures carry their parent uuid as a plain string.
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapParentUuid: (parent: string | null) => parent,
	normalParentUuidOf: (item: { type: string; data: { parent?: string | null } }) =>
		item.type === "file" || item.type === "directory" ? (item.data.parent ?? null) : null
}))
vi.mock("@/lib/cache", () => ({
	default: {
		get rootUuid() {
			return h.cache.rootUuid
		},
		uuidToAnyDriveItem: h.items,
		directoryUuidToAnyNormalDir: h.dirs,
		getNormalDir: (uuid: string) => {
			const dir = h.dirs.get(uuid) as { tag: string; inner: [unknown] } | undefined

			return dir && dir.tag === "Dir" ? dir.inner[0] : undefined
		}
	}
}))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/alerts", () => ({ default: { error: vi.fn() } }))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/features/drive/drive", () => ({ default: { move: vi.fn(), rename: vi.fn() } }))
vi.mock("@/lib/prompts", () => ({ default: { choose: h.choose } }))
vi.mock("@/lib/unlockedForeground", () => ({ unlockedForegroundGate: { isOpen: () => true, whenOpen: async () => {} } }))
vi.mock("@/queries/useAccount.query", () => ({ accountQueryGet: () => undefined }))
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryReadNormalParent: vi.fn(async (uuid: string) => h.listings.get(uuid) ?? []),
	driveItemsQueryGet: ({ path }: { path: { uuid: string | null } }) => h.listings.get(path.uuid ?? "")
}))
vi.mock("@/features/copy/copyRunner", () => ({ default: { start: vi.fn(() => "job-1") } }))

import { ancestryHits } from "@filen/shared"
import { cachedParentOf, canPasteInto } from "@/features/drive/clipboard"
import { copyDestinationOf } from "@/features/drive/copyDestination"
import { buildPasteHereMenuButtons, buildPasteIntoMenuButton, pasteClipboard } from "@/features/drive/components/clipboardMenu"
import useDriveClipboardStore, { type DriveClipboardEntry } from "@/features/drive/store/useDriveClipboard.store"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import drive from "@/features/drive/drive"
import { driveItemsQueryReadNormalParent } from "@/features/drive/queries/useDriveItems.query"
import copyRunner from "@/features/copy/copyRunner"
import { unlockedForegroundGate } from "@/lib/unlockedForeground"
import alerts from "@/lib/alerts"
import events from "@/lib/events"
import type { AnyNormalDir } from "@filen/sdk-rs"
import type { DriveItem } from "@/types"

const t = ((key: string, options?: { count?: number }) => (options?.count === undefined ? key : `${key}:${options.count}`)) as unknown as TFunction

function dir(uuid: string, parent: string | null): DriveItem {
	return { type: "directory", data: { uuid, parent, decryptedMeta: { name: `name-${uuid}` } } } as unknown as DriveItem
}

function file(uuid: string, parent: string | null): DriveItem {
	return { type: "file", data: { uuid, parent, decryptedMeta: { name: `name-${uuid}` } } } as unknown as DriveItem
}

function normalDir(uuid: string, tag: "Dir" | "Root" = "Dir"): AnyNormalDir {
	return { tag, inner: [{ uuid }] } as unknown as AnyNormalDir
}

// An own directory as the cache holds it: the SDK Dir under its parent.
function ownDir(uuid: string, parent: string | null): void {
	h.dirs.set(uuid, { tag: "Dir", inner: [{ uuid, parent }] })
	h.items.set(uuid, dir(uuid, parent))
}

// root ─ a ─ b ─ c
function seedTree(): void {
	ownDir("a", "root")
	ownDir("b", "a")
	ownDir("c", "b")
}

beforeEach(() => {
	vi.clearAllMocks()
	h.items.clear()
	h.dirs.clear()
	h.listings.clear()
	h.choose.mockReset().mockResolvedValue(null)
	h.cache.rootUuid = "root"
	useDriveClipboardStore.getState().clear()
	seedTree()
})

describe("cachedParentOf", () => {
	it("reads own directories' parents, null at the root and undefined when uncached", () => {
		expect(cachedParentOf("c")).toBe("b")
		expect(cachedParentOf("a")).toBe("root")
		expect(cachedParentOf("root")).toBeNull()
		expect(cachedParentOf("x")).toBeUndefined()
	})

	it("drives ancestryHits over the cached tree, loops unresolved", () => {
		expect(ancestryHits("c", new Set(["a"]), cachedParentOf)).toBe(true)
		expect(ancestryHits("a", new Set(["c"]), cachedParentOf)).toBe(false)
		expect(ancestryHits("x", new Set(["a"]), cachedParentOf)).toBe("unresolved")

		ownDir("loop1", "loop2")
		ownDir("loop2", "loop1")

		expect(ancestryHits("loop1", new Set(["a"]), cachedParentOf)).toBe("unresolved")
	})

	it("walks through a shared-out directory, which the uuid→item map holds as its shared variant", () => {
		// A shared-out listing overwrites the own directory's item entry; the own-directory map keeps the Dir.
		h.items.set("b", { type: "sharedRootDirectory", data: { uuid: "b" } })

		expect(ancestryHits("c", new Set(["x"]), cachedParentOf)).toBe(false)
		expect(ancestryHits("c", new Set(["a"]), cachedParentOf)).toBe(true)
		expect(canPasteInto({ entry: { mode: "copy", items: [dir("x", "root")] }, targetUuid: "c", allowCut: true })).toBe(true)
	})
})

describe("canPasteInto", () => {
	const copyOf = (items: DriveItem[]): DriveClipboardEntry => ({ mode: "copy", items })
	const cutOf = (items: DriveItem[]): DriveClipboardEntry => ({ mode: "cut", items })

	it("refuses an empty clipboard", () => {
		expect(canPasteInto({ entry: null, targetUuid: "a", allowCut: true })).toBe(false)
		expect(canPasteInto({ entry: copyOf([]), targetUuid: "a", allowCut: true })).toBe(false)
	})

	it("refuses a directory into itself or below it, allows it elsewhere and beside itself", () => {
		const entry = copyOf([h.items.get("a") as DriveItem])

		expect(canPasteInto({ entry, targetUuid: "a", allowCut: true })).toBe(false)
		expect(canPasteInto({ entry, targetUuid: "c", allowCut: true })).toBe(false)
		expect(canPasteInto({ entry, targetUuid: null, allowCut: true })).toBe(true)
		expect(canPasteInto({ entry, targetUuid: "root", allowCut: true })).toBe(true)
	})

	it("refuses directories into an unresolved chain but lets files through", () => {
		expect(canPasteInto({ entry: copyOf([h.items.get("a") as DriveItem]), targetUuid: "unknown", allowCut: true })).toBe(false)
		expect(canPasteInto({ entry: copyOf([file("f", "a")]), targetUuid: "unknown", allowCut: true })).toBe(true)
	})

	it("offers a cut only where it may move, and never where every item already is", () => {
		const items = [file("f1", "a"), file("f2", "a")]

		expect(canPasteInto({ entry: cutOf(items), targetUuid: "b", allowCut: false })).toBe(false)
		expect(canPasteInto({ entry: cutOf(items), targetUuid: "a", allowCut: true })).toBe(false)
		expect(canPasteInto({ entry: cutOf([...items, file("f3", "b")]), targetUuid: "a", allowCut: true })).toBe(true)
		expect(canPasteInto({ entry: cutOf(items), targetUuid: "b", allowCut: true })).toBe(true)
		// The root may be addressed by null or by its uuid.
		expect(canPasteInto({ entry: cutOf([file("r", "root")]), targetUuid: null, allowCut: true })).toBe(false)
	})

	it("derives the guard once per clipboard entry, not per row render", () => {
		let indexReads = 0
		const items = new Proxy([file("f1", "a"), dir("d1", "a"), file("f2", "a")], {
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) {
					indexReads++
				}

				return Reflect.get(target, key, receiver)
			}
		})
		const entry: DriveClipboardEntry = { mode: "cut", items }

		for (let i = 0; i < 100; i++) {
			canPasteInto({ entry, targetUuid: "b", allowCut: true })
		}

		expect(indexReads).toBe(3)
	})

	it("lets a copy land beside its source", () => {
		expect(canPasteInto({ entry: copyOf([file("f1", "a")]), targetUuid: "a", allowCut: false })).toBe(true)
	})
})

describe("copyDestinationOf", () => {
	it("names the root and cached directories", () => {
		expect(copyDestinationOf(normalDir("root", "Root"))).toEqual({ uuid: null, name: "drive" })
		expect(copyDestinationOf(normalDir("root"))).toEqual({ uuid: null, name: "drive" })
		expect(copyDestinationOf(normalDir("b"))).toEqual({ uuid: "b", name: "name-b" })
		expect(copyDestinationOf(normalDir("zz"))).toEqual({ uuid: "zz", name: "zz" })
	})
})

describe("pasteClipboard", () => {
	it("copy: starts ONE job for every item and keeps the clipboard", async () => {
		const items = [file("f1", "a"), file("f2", "a")]

		useDriveClipboardStore.getState().set({ mode: "copy", items })

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: false })
		await pasteClipboard({ targetDir: normalDir("c"), allowCut: false })

		expect(copyRunner.start).toHaveBeenCalledTimes(2)
		expect(copyRunner.start).toHaveBeenCalledWith({ items, destination: { uuid: "b", name: "name-b" }, destinationDir: normalDir("b") })
		expect(runWithLoading).not.toHaveBeenCalled()
		expect(useDriveClipboardStore.getState().entry).toEqual({ mode: "copy", items })
	})

	it("copy: copies each item as it is now, after a rename or content save since the copy", async () => {
		const saved = { type: "file", data: { uuid: "f2", parent: "a", decryptedMeta: { name: "renamed" } } } as unknown as DriveItem
		const renamedDir = { type: "directory", data: { uuid: "a", parent: "root", decryptedMeta: { name: "renamed-a" } } } as unknown as DriveItem

		useDriveClipboardStore.getState().set({ mode: "copy", items: [file("f1", "a"), dir("a", "root")] })
		events.emit("driveItemUpdated", { previousUuid: "f1", item: saved })
		events.emit("driveItemUpdated", { previousUuid: "a", item: renamedDir })

		// The replaced entry is guarded afresh: the directory still can't land in itself or below.
		expect(canPasteInto({ entry: useDriveClipboardStore.getState().entry, targetUuid: "c", allowCut: false })).toBe(false)

		await pasteClipboard({ targetDir: normalDir("c"), allowCut: false })

		expect(copyRunner.start).not.toHaveBeenCalled()

		await pasteClipboard({ targetDir: normalDir("root", "Root"), allowCut: false })

		expect(copyRunner.start).toHaveBeenCalledExactlyOnceWith({
			items: [saved, renamedDir],
			destination: { uuid: null, name: "drive" },
			destinationDir: normalDir("root", "Root")
		})
	})

	it("cut: moves each item behind the loader and clears the clipboard", async () => {
		const items = [file("f1", "a"), dir("d1", "a")]

		useDriveClipboardStore.getState().set({ mode: "cut", items })

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(runWithLoading).toHaveBeenCalledTimes(1)
		expect(drive.move).toHaveBeenCalledTimes(2)
		expect(drive.move).toHaveBeenCalledWith({ item: items[0], newParent: normalDir("b") })
		expect(copyRunner.start).not.toHaveBeenCalled()
		expect(useDriveClipboardStore.getState().entry).toBeNull()
		expect(alerts.error).not.toHaveBeenCalled()
	})

	it("cut: puts back only what failed to move and alerts", async () => {
		const items = [file("f1", "a"), file("f2", "a"), file("f3", "a")]
		const error = new Error("move failed")

		vi.mocked(drive.move).mockImplementation(async ({ item }) => {
			if (item.data.uuid === "f2") {
				throw error
			}

			return item as Awaited<ReturnType<typeof drive.move>>
		})

		useDriveClipboardStore.getState().set({ mode: "cut", items })

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(useDriveClipboardStore.getState().entry).toEqual({ mode: "cut", items: [items[1]] })
		expect(useDriveClipboardStore.getState().cutUuids).toEqual(new Set(["f2"]))
		expect(alerts.error).toHaveBeenCalledWith(error)

		vi.mocked(drive.move).mockReset()
	})

	it("cut: moves each item as it is now, after a rename or content save since the cut", async () => {
		const cut = file("f1", "a")
		const saved = { type: "file", data: { uuid: "f2", parent: "a", decryptedMeta: { name: "renamed" } } } as unknown as DriveItem

		useDriveClipboardStore.getState().set({ mode: "cut", items: [cut] })
		events.emit("driveItemUpdated", { previousUuid: "f1", item: saved })

		expect(useDriveClipboardStore.getState().cutUuids).toEqual(new Set(["f2"]))

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(drive.move).toHaveBeenCalledExactlyOnceWith({ item: saved, newParent: normalDir("b") })
	})

	it("cut: what fails comes back as it is by then, and an item trashed meanwhile doesn't", async () => {
		const items = [file("f1", "a"), file("f2", "a"), file("f3", "a")]
		const renamed = { type: "file", data: { uuid: "f1", parent: "a", decryptedMeta: { name: "renamed" } } } as unknown as DriveItem

		vi.mocked(drive.move).mockImplementation(async ({ item }) => {
			if (item.data.uuid === "f1") {
				events.emit("driveItemUpdated", { previousUuid: "f1", item: renamed })
			}

			if (item.data.uuid === "f2") {
				events.emit("driveItemRemoved", { uuid: "f2" })
			}

			throw new Error("move failed")
		})

		useDriveClipboardStore.getState().set({ mode: "cut", items })

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(useDriveClipboardStore.getState().entry).toEqual({ mode: "cut", items: [renamed, items[2]] })

		vi.mocked(drive.move).mockReset()
	})

	it("re-checks the guard against the current clipboard", async () => {
		useDriveClipboardStore.getState().set({ mode: "cut", items: [dir("a", "root")] })

		await pasteClipboard({ targetDir: normalDir("c"), allowCut: true })

		expect(drive.move).not.toHaveBeenCalled()
		expect(useDriveClipboardStore.getState().entry).not.toBeNull()
	})
})

describe("pasteClipboard onto taken names", () => {
	const named = (item: DriveItem, name: string): DriveItem =>
		({ ...item, data: { ...item.data, decryptedMeta: { name } } }) as unknown as DriveItem
	const cut = (items: DriveItem[]) => useDriveClipboardStore.getState().set({ mode: "cut", items })
	const offered = () => h.choose.mock.calls[0]?.[0].choices.map(choice => choice.value)

	beforeEach(() => {
		vi.mocked(drive.rename).mockImplementation(async ({ item, newName }) => named(item, newName) as never)
	})

	afterEach(() => {
		vi.mocked(drive.move).mockReset()
		vi.mocked(drive.rename).mockReset()
	})

	it("asks once for the batch before anything moves; Replace moves onto the file", async () => {
		const items = [named(file("f1", "a"), "Report.pdf"), named(file("f2", "a"), "free.txt")]

		h.listings.set("b", [named(file("x", "b"), "report.PDF")])
		h.choose.mockImplementation(async () => {
			expect(drive.move).not.toHaveBeenCalled()
			expect(runWithLoading).not.toHaveBeenCalled()

			return "replace"
		})
		cut(items)

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(h.choose).toHaveBeenCalledTimes(1)
		expect(offered()).toEqual(["replace", "keepBoth", "skip"])
		expect(drive.rename).not.toHaveBeenCalled()
		expect(vi.mocked(drive.move).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual(["f1", "f2"])
	})

	it("Keep both renames the item where it is, clear of the names there, then moves it", async () => {
		h.listings.set("a", [named(file("s", "a"), "a (1).txt")])
		h.listings.set("b", [named(file("x", "b"), "a.txt")])
		h.choose.mockResolvedValue("keepBoth")
		cut([named(file("f1", "a"), "a.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(drive.rename).toHaveBeenCalledExactlyOnceWith({ item: expect.anything(), newName: "a (2).txt" })
		expect(drive.move).toHaveBeenCalledExactlyOnceWith({ item: named(file("f1", "a"), "a (2).txt"), newParent: normalDir("b") })
	})

	it("names the item back when the move fails after the rename", async () => {
		h.listings.set("b", [named(file("x", "b"), "a.txt")])
		h.choose.mockResolvedValue("keepBoth")
		vi.mocked(drive.move).mockRejectedValue(new Error("move failed"))
		cut([named(file("f1", "a"), "a.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(vi.mocked(drive.rename).mock.calls.map(([{ newName }]) => newName)).toEqual(["a (1).txt", "a.txt"])
		expect(alerts.error).toHaveBeenCalledTimes(1)
		expect(useDriveClipboardStore.getState().entry?.items).toHaveLength(1)
	})

	it("offers directories no Replace, and Skip leaves only the clashing item", async () => {
		h.listings.set("b", [named(dir("x", "b"), "docs")])
		h.choose.mockResolvedValue("skip")
		cut([named(dir("d1", "a"), "Docs"), named(file("f1", "a"), "free.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(offered()).toEqual(["keepBoth", "skip"])
		expect(vi.mocked(drive.move).mock.calls.map(([{ item }]) => item.data.uuid)).toEqual(["f1"])
	})

	it("reads a directory that doesn't answer at once behind the loader, which is gone before the question", async () => {
		let answer = (_: DriveItem[]): void => {}
		let isLoading = false

		vi.mocked(driveItemsQueryReadNormalParent).mockImplementationOnce(() => new Promise(resolve => (answer = resolve)))
		vi.mocked(runWithLoading).mockImplementationOnce(async fn => {
			isLoading = true

			const data = await fn(() => {})

			isLoading = false

			return { success: true, data, error: null } as never
		})
		h.choose.mockImplementation(async () => {
			expect(isLoading).toBe(false)

			return null
		})
		cut([named(file("f1", "a"), "a.txt")])

		const done = pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		await vi.waitFor(() => expect(isLoading).toBe(true))
		answer([named(file("x", "b"), "a.txt")])
		await done

		expect(h.choose).toHaveBeenCalledTimes(1)
		expect(drive.move).not.toHaveBeenCalled()
	})

	it("never shows the question over the biometric lock", async () => {
		h.listings.set("b", [named(file("x", "b"), "a.txt")])
		cut([named(file("f1", "a"), "a.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(h.choose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ gate: unlockedForegroundGate }))
	})

	it("an item that got there under another name since isn't asked about or renamed again", async () => {
		const there = named(file("f1", "b"), "a (1).txt")

		h.listings.set("b", [named(file("x", "b"), "a.txt"), there])
		h.choose.mockResolvedValue("keepBoth")
		cut([named(file("f1", "a"), "a.txt"), named(file("f2", "a"), "b.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(h.choose).not.toHaveBeenCalled()
		expect(drive.rename).not.toHaveBeenCalled()
		// As it is there, which drive.move leaves alone.
		expect(drive.move).toHaveBeenCalledWith({ item: there, newParent: normalDir("b") })
	})

	it("two items of one name clash with each other, and Replace never lets one replace the other", async () => {
		h.listings.set("b", [named(file("x", "b"), "a.txt")])
		h.choose.mockResolvedValue("replace")
		cut([named(file("f1", "a"), "a.txt"), named(file("f2", "c"), "a.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(
			vi
				.mocked(drive.move)
				.mock.calls.map(([{ item }]) => item.data.decryptedMeta?.name)
				.sort()
		).toEqual(["a (1).txt", "a.txt"])
	})

	it("moves nothing and keeps the cut when the prompt is dismissed or everything is skipped", async () => {
		h.listings.set("b", [named(file("x", "b"), "a.txt")])
		cut([named(file("f1", "a"), "a.txt")])

		const entry = useDriveClipboardStore.getState().entry

		for (const answer of [null, "skip"]) {
			h.choose.mockResolvedValue(answer)

			await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })
		}

		expect(runWithLoading).not.toHaveBeenCalled()
		expect(useDriveClipboardStore.getState().entry).toBe(entry)
	})

	it("does not paste a cut that was replaced while the prompt was up", async () => {
		h.listings.set("b", [named(file("x", "b"), "a.txt")])
		h.choose.mockImplementation(async () => {
			cut([file("other", "a")])

			return "replace"
		})
		cut([named(file("f1", "a"), "a.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(drive.move).not.toHaveBeenCalled()
		expect(useDriveClipboardStore.getState().entry?.items[0]?.data.uuid).toBe("other")
	})

	it("an item already there and undecryptable names are no conflict", async () => {
		const own = named(file("f1", "b"), "a.txt")
		const undecryptable = (uuid: string, parent: string) =>
			({ type: "file", data: { uuid, parent, decryptedMeta: null } }) as unknown as DriveItem

		h.listings.set("b", [own, undecryptable("u1", "b")])
		cut([own, undecryptable("u2", "a"), undecryptable("u3", "a")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(h.choose).not.toHaveBeenCalled()
		expect(drive.move).toHaveBeenCalledTimes(3)
	})

	it("asks about the cached names when the destination can't be read, and still moves an item they show there", async () => {
		vi.mocked(driveItemsQueryReadNormalParent).mockRejectedValueOnce(new Error("network"))
		h.listings.set("b", [named(file("x", "b"), "a.txt"), named(file("f2", "b"), "gone.txt")])
		h.choose.mockResolvedValueOnce("skip")
		cut([named(file("f1", "a"), "a.txt"), named(file("f2", "a"), "gone.txt")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(h.choose).toHaveBeenCalledTimes(1)
		expect(vi.mocked(drive.move).mock.calls.map(([{ item }]) => item)).toEqual([named(file("f2", "a"), "gone.txt")])
	})

	it("moves as before when the destination can't be read", async () => {
		vi.mocked(driveItemsQueryReadNormalParent).mockRejectedValueOnce(new Error("offline"))
		cut([file("f1", "a")])

		await pasteClipboard({ targetDir: normalDir("b"), allowCut: true })

		expect(h.choose).not.toHaveBeenCalled()
		expect(drive.move).toHaveBeenCalledTimes(1)
	})
})

describe("paste menu buttons", () => {
	it("offers nothing while the clipboard is empty", () => {
		expect(buildPasteHereMenuButtons({ entry: null, targetDir: normalDir("b"), allowCut: true, t })).toEqual([])
		expect(buildPasteIntoMenuButton({ entry: null, targetDir: normalDir("b"), allowCut: true, t })).toBeNull()
	})

	it("titles Paste by count, gates only Paste on the network, and Clear empties the clipboard", () => {
		const one = buildPasteHereMenuButtons({ entry: { mode: "copy", items: [file("f1", "a")] }, targetDir: normalDir("b"), allowCut: true, t })
		const three = buildPasteHereMenuButtons({
			entry: { mode: "copy", items: [file("f1", "a"), file("f2", "a"), file("f3", "a")] },
			targetDir: normalDir("b"),
			allowCut: true,
			t
		})

		expect(one.map(button => [button.id, button.title, button.requiresOnline === true, button.disabled])).toEqual([
			["paste", "paste", true, false],
			["clearClipboard", "clear_clipboard", false, undefined]
		])
		expect(three[0]?.title).toBe("paste_items:3")

		useDriveClipboardStore.getState().set({ mode: "copy", items: [file("f1", "a")] })
		one[1]?.onPress?.()

		expect(useDriveClipboardStore.getState().entry).toBeNull()
	})

	it("disables Paste here where it can't land, and hides Paste into there", () => {
		const entry: DriveClipboardEntry = { mode: "copy", items: [dir("a", "root")] }

		expect(buildPasteHereMenuButtons({ entry, targetDir: normalDir("c"), allowCut: true, t })[0]?.disabled).toBe(true)
		expect(buildPasteHereMenuButtons({ entry, targetDir: null, allowCut: true, t })[0]?.disabled).toBe(true)
		expect(buildPasteIntoMenuButton({ entry, targetDir: normalDir("c"), allowCut: true, t })).toBeNull()
		expect(buildPasteIntoMenuButton({ entry, targetDir: undefined, allowCut: true, t })).toBeNull()
		expect(buildPasteIntoMenuButton({ entry, targetDir: normalDir("x-sibling"), allowCut: true, t })).toBeNull()

		ownDir("sib", "root")

		expect(buildPasteIntoMenuButton({ entry, targetDir: normalDir("sib"), allowCut: true, t })?.id).toBe("pasteInto")
	})
})
