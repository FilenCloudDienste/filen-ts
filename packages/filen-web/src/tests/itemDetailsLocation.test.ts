// @vitest-environment jsdom

// The details' Location row: from the cached listings where current ones hold the whole chain, else one getItemInfo.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type ReactNode } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import type { Dir, File, SharedRootDir } from "@filen/sdk-rs"
import "@/lib/i18n"

const { getItemInfo, getDirSize, listDirectory } = vi.hoisted(() => ({
	getItemInfo: vi.fn<(item: Dir | File) => Promise<{ path: string | null; ancestors: Dir[] }>>(),
	getDirSize: vi.fn(() => Promise.resolve({ size: 0n, files: 0n, dirs: 0n })),
	listDirectory: vi.fn<() => Promise<{ dirs: Dir[]; files: File[] }>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		getItemInfo,
		listDirectory,
		getDirSize,
		getFileLinkStatus: () => Promise.resolve(null),
		getDirectoryLinkStatus: () => Promise.resolve(null),
		listSharedOutRoot: () => Promise.resolve({ dirs: [], files: [] })
	}
}))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/features/drive/hooks/useThumbnail", () => ({ useThumbnail: () => null }))
vi.mock("@/features/drive/lib/thumbnails", () => ({ invalidateThumbnail: vi.fn() }))
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, params }: { children: ReactNode; params: { _splat: string } }) =>
		createElement("a", { "data-splat": params._splat }, children)
}))

import { onlineManager } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { DRIVE_ROOT_UUID_QUERY_KEY } from "@/queries/driveRoot"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { socketAuthenticated, socketDropped } from "@/lib/sdk/socketSession"
import {
	driveListingQueryKey,
	driveListingQueryOptions,
	driveListingQueryUpdate,
	driveListingQueryUpdateGlobal,
	itemInfoQueryKey,
	markListingsStale
} from "@/features/drive/queries/drive"
import { InfoDialog } from "@/features/drive/components/infoDialog"
import { testUuid } from "@/tests/support/uuid"
import { receiverRole, sharerRole } from "@/tests/fixtures/sdk"

const ROOT = testUuid("root")

function dir(label: string, parent: string, name = label): Dir {
	return {
		uuid: testUuid(label),
		parent: testUuid(parent),
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	}
}

function rawFile(label: string, parent: string): File {
	return {
		uuid: testUuid(label),
		stableUUID: undefined,
		parent: testUuid(parent),
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name: `${label}.pdf`, mime: "application/pdf", modified: 0n, size: 1n, key: "k", version: 2 } }
	}
}

function file(label: string, parent: string): DriveItem {
	return narrowItem(rawFile(label, parent))
}

function sharedRootInner(label: string): SharedRootDir["inner"] {
	return { uuid: testUuid(label), color: "default", timestamp: 0n, meta: { type: "decoded", data: { name: label } } }
}

// getItemInfo's answer for an item below directories of these names: its path ends with the item's own name.
function answerBelow(item: string, ...names: string[]): { path: string; ancestors: Dir[] } {
	return { path: [...names, item].join("/"), ancestors: names.map((name, index) => dir(name, names[index - 1] ?? "root")) }
}

function splat(...labels: string[]): string {
	return labels.map(testUuid).join("/")
}

// Read under the live socket, so the listing is current.
async function seed(uuid: string | null, dirs: Dir[]): Promise<void> {
	listDirectory.mockResolvedValueOnce({ dirs, files: [] })
	await queryClient.query({ ...driveListingQueryOptions("drive", uuid), staleTime: 0 })
}

// Held, but not current: read while the socket was down, long ago.
async function seedOutdated(uuid: string | null, dirs: Dir[]): Promise<void> {
	socketDropped()
	await seed(uuid, dirs)
	socketAuthenticated()
	queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid }), dirs.map(narrowItem), { updatedAt: 1_000 })
}

async function settle(): Promise<void> {
	await act(async () => {
		for (let i = 0; i < 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	})
}

async function openInfo(item: DriveItem, variant: DriveVariant = "drive"): Promise<void> {
	render(createElement(InfoDialog, { item, variant, onClose: vi.fn() }), { wrapper: queryClientWrapper(queryClient) })
	await settle()
}

// Where the Location link reading `text` leads.
function location(text: string): string | undefined {
	return screen.queryAllByText(text).find(element => element.dataset["splat"] !== undefined)?.dataset["splat"]
}

beforeEach(async () => {
	socketAuthenticated()
	listDirectory.mockReset()
	getItemInfo.mockReset()
	getDirSize.mockClear()
	getItemInfo.mockResolvedValue(answerBelow("report.pdf", "from", "the", "server"))
	queryClient.clear()
	queryClient.setQueryData(DRIVE_ROOT_UUID_QUERY_KEY, ROOT)
	await seed(null, [dir("a", "root"), dir("c", "root")])
	await seed(testUuid("a"), [dir("b", "a")])
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("details location", () => {
	it("names the directories a cached chain holds, without a request", async () => {
		await openInfo(file("report", "b"))

		expect(location("a/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)
		expect(getItemInfo).not.toHaveBeenCalled()
	})

	it("resolves an item at the drive root without a request", async () => {
		await openInfo(file("report", "root"))

		expect(location("Cloud Drive")).toBe("")
		expect(getItemInfo).not.toHaveBeenCalled()
	})

	it("answers offline", async () => {
		onlineManager.setOnline(false)
		await openInfo(file("report", "b"))

		expect(location("a/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)
	})

	it("asks once when a link is missing, never taking it for the root", async () => {
		await openInfo(file("report", "unlisted"))

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(location("from/the/server")).toBe(splat("from", "the", "server"))
	})

	it("names the drive root for an item the server finds there", async () => {
		getItemInfo.mockResolvedValue(answerBelow("report.pdf"))
		await openInfo(file("report", "unlisted"))

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(location("Cloud Drive")).toBe("")
	})

	it("shows no location where the server's walk fails, never the drive root", async () => {
		getItemInfo.mockResolvedValue({ path: null, ancestors: [] })
		await openInfo(file("report", "unlisted"))

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(screen.queryByText("Location")).toBeNull()
	})

	it("keeps a slash in a directory's name", async () => {
		getItemInfo.mockResolvedValue(answerBelow("report.pdf", "in/out"))
		await openInfo(file("report", "unlisted"))

		expect(location("in/out")).toBe(splat("in/out"))
	})

	it("offline, says so where neither a listing nor an earlier answer knows", async () => {
		onlineManager.setOnline(false)
		await openInfo(file("report", "unlisted"))

		expect(screen.getByText("Location").nextElementSibling?.textContent).toBe("Unavailable offline")
	})

	it("asks once when an ancestor's name is unreadable", async () => {
		await seed(testUuid("a"), [{ ...dir("b", "a"), meta: { type: "encrypted", data: "x" } }])
		await openInfo(file("report", "b"))

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(screen.getByText("from/the/server")).toBeTruthy()
	})

	it("takes an outdated listing's chain only until the server answers", async () => {
		const answer = Promise.withResolvers<{ path: string; ancestors: Dir[] }>()

		getItemInfo.mockReturnValueOnce(answer.promise)
		await seedOutdated(null, [dir("a", "root", "old name")])
		await openInfo(file("report", "b"))

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(location("old name/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)

		answer.resolve({ path: "elsewhere/a/b/report.pdf", ancestors: [dir("e", "root", "elsewhere"), dir("a", "e"), dir("b", "a")] })
		await settle()

		expect(location("elsewhere/a/b")).toBe(`${testUuid("e")}/${testUuid("a")}/${testUuid("b")}`)
		expect(getItemInfo).toHaveBeenCalledTimes(1)
	})

	it("keeps the server's answer when an outdated listing is patched after it", async () => {
		getItemInfo.mockResolvedValue({ path: "new name/report.pdf", ancestors: [dir("a", "root", "new name")] })
		await seedOutdated(null, [dir("a", "root", "old name")])
		await openInfo(file("report", "a"))
		expect(location("new name")).toBe(testUuid("a"))

		act(() => {
			driveListingQueryUpdate(null, { type: "upsert", items: [narrowItem(dir("unrelated", "root"))] })
		})
		await settle()

		expect(location("new name")).toBe(testUuid("a"))
		expect(getItemInfo).toHaveBeenCalledTimes(1)
	})

	it("keeps the server's answer when patches complete an outdated chain after it", async () => {
		await seedOutdated(null, [])
		await openInfo(file("report", "a"))
		expect(location("from/the/server")).toBe(splat("from", "the", "server"))

		act(() => {
			driveListingQueryUpdate(null, { type: "upsert", items: [narrowItem(dir("a", "root"))] })
		})
		await settle()

		expect(location("from/the/server")).toBe(splat("from", "the", "server"))
		expect(getItemInfo).toHaveBeenCalledTimes(1)
	})

	it("keeps an outdated listing's chain when the server's walk fails", async () => {
		getItemInfo.mockResolvedValue({ path: null, ancestors: [] })
		await seedOutdated(null, [dir("a", "root")])
		await openInfo(file("report", "b"))

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(location("a/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)
	})

	it("offline, prefers a chain that was current until the listings went stale over an answer before it", async () => {
		const item = file("report", "b")

		queryClient.setQueryData(itemInfoQueryKey(item.data.uuid), answerBelow("report.pdf", "older", "answer"))
		await openInfo(item)
		act(() => {
			onlineManager.setOnline(false)
			markListingsStale()
		})
		await settle()

		expect(location("a/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)
	})

	it("names a directory as its parent's current listing does, not as an outdated flat listing", async () => {
		queryClient.clear()
		queryClient.setQueryData(DRIVE_ROOT_UUID_QUERY_KEY, ROOT)
		queryClient.setQueryData(driveListingQueryKey({ variant: "favorites", uuid: null }), [narrowItem(dir("b", "a", "old name"))])
		await seed(null, [dir("a", "root")])
		await seed(testUuid("a"), [dir("b", "a")])
		await openInfo(file("report", "b"))

		expect(location("a/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)
		expect(getItemInfo).not.toHaveBeenCalled()
	})

	it("asks once when the listings go stale while open", async () => {
		await openInfo(file("report", "b"))
		expect(getItemInfo).not.toHaveBeenCalled()

		act(() => {
			markListingsStale()
		})
		await settle()

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(location("from/the/server")).toBe(splat("from", "the", "server"))
	})

	it("offline, shows whichever was read last: the cached chain or an earlier answer", async () => {
		const item = file("report", "b")

		await seedOutdated(null, [dir("a", "root", "old name")])
		onlineManager.setOnline(false)
		queryClient.setQueryData(itemInfoQueryKey(item.data.uuid), answerBelow("report.pdf", "older", "answer"), { updatedAt: 500 })
		await openInfo(item)

		expect(location("old name/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)

		act(() => {
			queryClient.setQueryData(itemInfoQueryKey(item.data.uuid), answerBelow("report.pdf", "newer", "answer"), { updatedAt: 2_000 })
		})
		await settle()

		expect(location("newer/answer")).toBe(splat("newer", "answer"))
	})

	it.each([
		["sharedOut", receiverRole(7, "friend@filen.io")],
		["sharedIn", sharerRole(7, "friend@filen.io")]
	] as const)("shows no location for a %s root row, without a request", async (variant, sharingRole) => {
		await openInfo(narrowItem({ inner: sharedRootInner("share"), sharingRole, writeAccess: true } satisfies SharedRootDir), variant)

		expect(getItemInfo).not.toHaveBeenCalled()
		expect(screen.queryByText("Location")).toBeNull()
		// The directory's size still loads.
		expect(getDirSize).toHaveBeenCalledTimes(1)
		expect(screen.getByText("Files")).toBeTruthy()
	})

	it("shows no location for a shared root row whose own row's answer is cached", async () => {
		queryClient.setQueryData(itemInfoQueryKey(testUuid("share")), { path: "older/answer", ancestors: [] })
		await openInfo(
			narrowItem({
				inner: sharedRootInner("share"),
				sharingRole: receiverRole(7, "friend@filen.io"),
				writeAccess: true
			} satisfies SharedRootDir),
			"sharedOut"
		)

		expect(getItemInfo).not.toHaveBeenCalled()
		expect(screen.queryByText("Location")).toBeNull()
	})

	it("shows no location for a nested row of someone else's share, without a request", async () => {
		const sharingRole = sharerRole(7, "friend@filen.io")

		await openInfo(narrowItem({ inner: dir("theirs", "share"), sharedTag: true, sharingRole }), "sharedIn")

		expect(getItemInfo).not.toHaveBeenCalled()
		expect(screen.queryByText("Location")).toBeNull()
		expect(getDirSize).toHaveBeenCalledTimes(1)
		expect(screen.getByText("Files")).toBeTruthy()

		cleanup()
		await openInfo(narrowItem({ ...rawFile("theirs", "share"), sharingRole }), "sharedIn")

		expect(getItemInfo).not.toHaveBeenCalled()
		expect(screen.queryByText("Location")).toBeNull()
	})

	it("asks once for a nested row the user shared out, one of their own", async () => {
		await openInfo(
			narrowItem({ inner: dir("mine", "share"), sharedTag: true, sharingRole: receiverRole(7, "friend@filen.io") }),
			"sharedOut"
		)

		expect(getItemInfo).toHaveBeenCalledTimes(1)
		expect(location("from/the/server")).toBe(splat("from", "the", "server"))
	})

	it("follows an ancestor's rename and move while open", async () => {
		await openInfo(file("report", "b"))

		act(() => {
			driveListingQueryUpdateGlobal({ type: "replace", uuid: testUuid("a"), replace: () => narrowItem(dir("a", "root", "renamed")) })
		})
		await waitFor(() => {
			expect(location("renamed/b")).toBe(`${testUuid("a")}/${testUuid("b")}`)
		})

		await seed(testUuid("c"), [])
		act(() => {
			driveListingQueryUpdateGlobal({ type: "remove", uuid: testUuid("b") })
			driveListingQueryUpdate(testUuid("c"), { type: "upsert", items: [narrowItem(dir("b", "c"))] })
		})
		await waitFor(() => {
			expect(location("c/b")).toBe(`${testUuid("c")}/${testUuid("b")}`)
		})
		expect(getItemInfo).not.toHaveBeenCalled()
	})

	it("asks when an ancestor moves to where no cached listing holds it, and takes the cached chain back up", async () => {
		await openInfo(file("report", "b"))

		act(() => {
			driveListingQueryUpdateGlobal({ type: "remove", uuid: testUuid("b") })
		})
		await waitFor(() => {
			expect(screen.getByText("from/the/server")).toBeTruthy()
		})

		// A listing change that leaves the chain unresolved asks nothing more.
		await act(async () => {
			await seed(testUuid("c"), [dir("d", "c")])
		})
		await settle()
		expect(getItemInfo).toHaveBeenCalledTimes(1)

		await act(async () => {
			await seed(testUuid("c"), [dir("b", "c")])
		})
		await waitFor(() => {
			expect(location("c/b")).toBe(`${testUuid("c")}/${testUuid("b")}`)
		})
		expect(getItemInfo).toHaveBeenCalledTimes(1)
	})
})
