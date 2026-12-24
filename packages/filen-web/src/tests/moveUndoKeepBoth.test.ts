// @vitest-environment jsdom

// The Undo of a move whose name conflict was answered with Keep both, over the real move and rename: the item goes back
// under the name the server holds, and takes its original one only once it is out of the destination.
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { ExternalToast } from "sonner"
import type { Dir, File } from "@filen/sdk-rs"
import "@/lib/i18n"

const { sdk, askNameConflicts, toast } = vi.hoisted(() => ({
	sdk: { renameFile: vi.fn(), renameDirectory: vi.fn(), moveFile: vi.fn(), moveDirectory: vi.fn() },
	askNameConflicts: vi.fn(),
	toast: Object.assign(vi.fn(), {
		success: vi.fn<(title: string, options?: ExternalToast) => string>(),
		error: vi.fn<(title: string, options?: ExternalToast) => string>(),
		dismiss: vi.fn()
	})
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } }) }))
vi.mock("@/features/drive/lib/nameConflictAsk", () => ({ askNameConflicts }))
vi.mock("sonner", () => ({ toast }))
// The held listings answer without a request.
vi.mock("@/queries/queryNow", () => ({
	queryNow: ({ queryKey }: { queryKey: readonly unknown[] }) => Promise.resolve(queryClient.getQueryData(queryKey))
}))

import { driveItemName } from "@filen/shared"
import { queryClient } from "@/queries/client"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import type { DriveItem } from "@/features/drive/lib/item"
import { performMove } from "@/features/drive/lib/dnd"
import { mockDirItem, mockFileItem } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"

const HOME = testUuid("home")
const DOCS = testUuid("docs")

function file(label: string, name: string, parent: File["parent"]): DriveItem {
	return mockFileItem({
		uuid: testUuid(label),
		parent,
		meta: { type: "decoded", data: { name, mime: "text/plain", modified: 0n, size: 1n, key: "key", version: 2 } }
	})
}

function directory(label: string, name: string, parent: Dir["parent"]): DriveItem {
	return mockDirItem({ uuid: testUuid(label), parent, meta: { type: "decoded", data: { name } } })
}

// What the server was asked, in order.
let calls: string[] = []

function nameOf(item: File | Dir): string {
	return item.meta.type === "decoded" ? item.meta.data.name : ""
}

function where(uuid: string): string {
	return uuid === HOME ? "home" : "docs"
}

function move<T extends File | Dir>(item: T, parent: T["parent"]): Promise<T> {
	calls.push(`move ${nameOf(item)} to ${where(parent)}`)

	return Promise.resolve({ ...item, parent })
}

function recordRename(item: File | Dir, name: string): void {
	calls.push(`rename ${nameOf(item)} to ${name} in ${where(item.parent)}`)
}

function renameFile(item: File, name: string): Promise<File> {
	recordRename(item, name)

	return Promise.resolve(item.meta.type === "decoded" ? { ...item, meta: { type: "decoded", data: { ...item.meta.data, name } } } : item)
}

function renameDirectory(item: Dir, name: string): Promise<Dir> {
	recordRename(item, name)

	return Promise.resolve(item.meta.type === "decoded" ? { ...item, meta: { type: "decoded", data: { ...item.meta.data, name } } } : item)
}

function list(uuid: string, items: DriveItem[]): void {
	queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid }), items)
}

function listed(uuid: string): string[] {
	return (queryClient.getQueryData<DriveItem[]>(driveListingQueryKey({ variant: "drive", uuid })) ?? []).map(driveItemName)
}

function click(options: ExternalToast | undefined, label: string): void {
	const action = options?.action

	if (action === undefined || action === null || typeof action !== "object" || !("onClick" in action) || action.label !== label) {
		throw new Error(`no ${label} action`)
	}

	calls = []
	action.onClick({} as never)
}

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.clear()
	calls = []
	sdk.moveFile.mockImplementation(move)
	sdk.moveDirectory.mockImplementation(move)
	sdk.renameFile.mockImplementation(renameFile)
	sdk.renameDirectory.mockImplementation(renameDirectory)
	askNameConflicts.mockResolvedValue({ choices: ["keepBoth"], nested: "keepBoth" })
})

describe("undo of a move that kept both", () => {
	it.each([
		["file", file("moved", "photo.jpg", HOME), file("held", "photo.jpg", DOCS), "photo.jpg", "photo (1).jpg"],
		["directory", directory("moved", "Trip", HOME), directory("held", "Trip", DOCS), "Trip", "Trip (1)"]
	])("moves a %s back under its current name, then gives it its own", async (_kind, item, held, original, current) => {
		const other = file("other", "other.txt", HOME)

		list(HOME, [item, other])
		list(DOCS, [held])

		await performMove([item, other], { uuid: DOCS, name: "Docs" })
		expect(listed(DOCS)).toEqual(expect.arrayContaining([original, current, "other.txt"]))

		click(toast.success.mock.lastCall?.[1], "Undo")
		await vi.waitFor(() => {
			expect(toast.success).toHaveBeenLastCalledWith("Moved 2 items back", expect.anything())
		})

		expect(calls).toHaveLength(3)
		expect(calls.slice(0, 2)).toEqual(expect.arrayContaining([`move ${current} to home`, "move other.txt to home"]))
		expect(calls[2]).toBe(`rename ${current} to ${original} in home`)
		expect(listed(HOME).sort()).toEqual([original, "other.txt"].sort())
		expect(listed(DOCS)).toEqual([original])
	})

	it("fails the item whose rename back fails, and Try again finishes it", async () => {
		const item = file("moved", "photo.jpg", HOME)

		list(HOME, [item])
		list(DOCS, [file("held", "photo.jpg", DOCS)])
		await performMove([item], { uuid: DOCS, name: "Docs" })

		sdk.renameFile.mockRejectedValueOnce(new Error("taken"))
		click(toast.success.mock.lastCall?.[1], "Undo")
		await vi.waitFor(() => {
			expect(toast.error).toHaveBeenLastCalledWith("Couldn't move photo.jpg back", expect.anything())
		})
		expect(listed(HOME)).toEqual(["photo (1).jpg"])

		click(toast.error.mock.lastCall?.[1], "Try again")
		await vi.waitFor(() => {
			expect(toast.success).toHaveBeenLastCalledWith("Moved photo.jpg back", expect.anything())
		})
		expect(calls).toEqual(["move photo (1).jpg to home", "rename photo (1).jpg to photo.jpg in home"])
		expect(listed(HOME)).toEqual(["photo.jpg"])
	})

	it("renames nothing when the move back fails", async () => {
		const item = file("moved", "photo.jpg", HOME)

		list(HOME, [item])
		list(DOCS, [file("held", "photo.jpg", DOCS)])
		await performMove([item], { uuid: DOCS, name: "Docs" })

		sdk.moveFile.mockRejectedValueOnce(new Error("offline"))
		click(toast.success.mock.lastCall?.[1], "Undo")
		await vi.waitFor(() => {
			expect(toast.error).toHaveBeenLastCalledWith("Couldn't move photo.jpg back", expect.anything())
		})
		expect(calls).toEqual([])
		expect(listed(DOCS)).toEqual(["photo.jpg", "photo (1).jpg"])
	})
})
