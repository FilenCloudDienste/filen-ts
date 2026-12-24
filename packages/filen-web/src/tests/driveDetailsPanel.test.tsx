// @vitest-environment jsdom

// The listing's details panel: shown only while something is selected, a close the device remembers, a sheet below
// the breakpoint that only its toggle or Info opens, remote reads only once a selection holds still (and a photo's
// header read cancelled when it does not), and a selection's totals.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useState, type ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import type { Dir, DirSizeResponse, File, FilePublicLink, SharedRootDirsAndFiles } from "@filen/sdk-rs"
import { formatBytes } from "@filen/shared"
import { mockSharedFile, receiverRole } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"
import "@/lib/i18n"

const { viewport, stored, sdk } = vi.hoisted(() => ({
	viewport: { wide: true },
	stored: new Map<string, unknown>(),
	sdk: {
		getItemInfo: vi.fn((_item: unknown) => Promise.resolve({ path: "at-the-root.pdf", ancestors: [] })),
		getDirSize: vi.fn<(dir: unknown) => Promise<DirSizeResponse>>(),
		getFileLinkStatus: vi.fn<() => Promise<FilePublicLink | null>>(() => Promise.resolve(null)),
		getDirectoryLinkStatus: vi.fn(() => Promise.resolve(null)),
		listSharedOutRoot: vi.fn<() => Promise<SharedRootDirsAndFiles>>(() => Promise.resolve({ dirs: [], files: [] })),
		trashFile: vi.fn<(file: File) => Promise<File>>(),
		restoreFile: vi.fn<(file: File) => Promise<File>>(),
		readFileBytesRange: vi.fn((..._args: unknown[]) => new Promise<Uint8Array>(() => undefined)),
		cancelPreviewDownload: vi.fn((_token: string) => Promise.resolve())
	}
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: sdk }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: (key: string) => Promise.resolve(stored.get(key) ?? null),
	kvSetJson: (key: string, value: unknown) => {
		stored.set(key, value)

		return Promise.resolve()
	},
	kvDelete: () => Promise.resolve(),
	kvKeys: () => Promise.resolve([])
}))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/features/shell/lib/sidePanelLayout", () => ({
	isSidePanelNarrow: () => !viewport.wide,
	subscribeToSidePanelBreakpoint: () => () => undefined,
	useIsSidePanelNarrow: () => !viewport.wide
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/drive/hooks/useThumbnail", () => ({ useThumbnail: () => null }))
vi.mock("@/features/drive/lib/thumbnails", () => ({ invalidateThumbnail: vi.fn() }))
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children: ReactNode }) => createElement("a", null, children),
	useNavigate: () => vi.fn(),
	useRouter: () => ({ state: { location: { pathname: "/drive" } } }),
	useRouterState: () => ""
}))

const { queryClient } = await import("@/queries/client")
const { queryClientWrapper } = await import("@/tests/testQueryClient")
const { narrowItem } = await import("@/features/drive/lib/item")
const { directorySizeQueryKey, discardListingPatches, driveItemLinkStatusQueryKey, driveListingQueryKey } =
	await import("@/features/drive/queries/drive")
const { restoreItems, trashItems } = await import("@/features/drive/lib/actions")
const { DriveDetailsHost, DriveDetailsToggle } = await import("@/features/drive/components/detailsPanel")
const { driveDetailsPanel, loadDriveDetailsPanelOpen, openDriveDetails } = await import("@/features/drive/store/useDriveDetailsPanel")
const { useDriveStore } = await import("@/features/drive/store/useDriveStore")
const { DETAILS_SETTLE_MS } = await import("@/features/drive/components/itemDetails.logic")
const { SidePanelSlotContext } = await import("@/features/shell/lib/sidePanelSlot")
const { registerAllActions } = await import("@/lib/keymap/actions")

type DriveItem = ReturnType<typeof narrowItem>

registerAllActions()

function rawFile(label: string, size: number, name = `${label}.pdf`, mime = "application/pdf"): File {
	return {
		uuid: testUuid(label),
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: BigInt(size),
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime, modified: 1_700_000_000_000n, size: BigInt(size), key: "k", version: 2 } }
	}
}

function file(...args: Parameters<typeof rawFile>): DriveItem {
	return narrowItem(rawFile(...args))
}

function directory(label: string): DriveItem {
	const raw: Dir = {
		uuid: testUuid(label),
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: label } }
	}

	return narrowItem(raw)
}

// The listing's mount, with the shell's side-panel slot beside it and the selection bar's toggle.
function Listing({ items, toggle = false, suspended = false }: { items: DriveItem[]; toggle?: boolean; suspended?: boolean }) {
	const [slot, setSlot] = useState<HTMLDivElement | null>(null)

	return (
		<SidePanelSlotContext value={slot}>
			{toggle ? <DriveDetailsToggle /> : null}
			<DriveDetailsHost
				items={items}
				variant="drive"
				suspended={suspended}
				onDialogAction={vi.fn()}
			/>
			<div ref={setSlot} />
		</SidePanelSlotContext>
	)
}

const wrapper = queryClientWrapper(queryClient)

function renderListing(items: DriveItem[], toggle = false) {
	return render(createElement(Listing, { items, toggle }), { wrapper })
}

function panel(): HTMLElement | null {
	return screen.queryByRole("complementary")
}

async function pastSettle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, DETAILS_SETTLE_MS + 50))
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	viewport.wide = true
	stored.clear()
	queryClient.clear()
	discardListingPatches()
	driveDetailsPanel.useStore.setState({ panelOpen: true, drawerKey: null, focusRequestedFor: null })
	useDriveStore.getState().clearSelectedItems()
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("visibility", () => {
	it("is hidden while nothing is selected", () => {
		renderListing([])

		expect(panel()).toBeNull()
	})

	it("shows beside the listing once something is selected", async () => {
		const view = renderListing([])

		view.rerender(createElement(Listing, { items: [file("a", 10)] }))

		await waitFor(() => {
			expect(panel()).not.toBeNull()
		})
		expect(screen.getByText("a.pdf")).toBeTruthy()
	})

	it("remembers a close on this device: later selections keep it hidden until the toggle reopens it", async () => {
		const view = renderListing([file("a", 10)], true)

		await waitFor(() => {
			expect(panel()).not.toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Close" }))

		expect(panel()).toBeNull()
		expect(stored.get("drive.detailsPanelOpen.v1")).toBe(false)

		view.rerender(createElement(Listing, { items: [file("b", 10)], toggle: true }))
		expect(panel()).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Details" }))

		await waitFor(() => {
			expect(panel()).not.toBeNull()
		})
		expect(stored.get("drive.detailsPanelOpen.v1")).toBe(true)
	})

	it("reads the stored choice at boot", async () => {
		stored.set("drive.detailsPanelOpen.v1", false)

		await loadDriveDetailsPanelOpen()

		expect(driveDetailsPanel.useStore.getState().panelOpen).toBe(false)
		renderListing([file("a", 10)])
		expect(panel()).toBeNull()
	})

	it("below the breakpoint, opens as a sheet from its toggle only", async () => {
		viewport.wide = false
		renderListing([file("a", 10)], true)

		expect(screen.queryByRole("dialog")).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Details" }))

		await waitFor(() => {
			expect(screen.getByRole("dialog", { name: "Details" })).toBeTruthy()
		})
	})

	it("the listing's Info selects the item it was offered for and opens the panel", () => {
		const item = file("a", 10)

		driveDetailsPanel.useStore.setState({ panelOpen: false })
		openDriveDetails([item])

		expect(useDriveStore.getState().selectedItems).toEqual([item])
		expect(driveDetailsPanel.useStore.getState().panelOpen).toBe(true)
	})
})

describe("lazy reads", () => {
	it("reads only the selection that held still, never one passed over", async () => {
		const a = file("a", 10)
		const b = file("b", 10)
		const c = file("c", 10)
		const view = renderListing([a])

		await waitFor(() => {
			expect(sdk.getItemInfo).toHaveBeenCalledTimes(1)
		})

		view.rerender(createElement(Listing, { items: [b] }))
		view.rerender(createElement(Listing, { items: [c] }))
		await pastSettle()

		await waitFor(() => {
			expect(sdk.getItemInfo).toHaveBeenCalledTimes(2)
		})
		expect(sdk.getItemInfo.mock.calls.map(([item]) => item)).toEqual([a.data, c.data])
	})

	it("reads nothing while a dialog covers it, and once it is uncovered", async () => {
		const photo = file("photo", 5_000_000, "photo.jpg", "image/jpeg")
		const view = renderListing([])

		view.rerender(createElement(Listing, { items: [photo], suspended: true }))
		await pastSettle()

		expect(sdk.getItemInfo).not.toHaveBeenCalled()
		expect(sdk.readFileBytesRange).not.toHaveBeenCalled()

		view.rerender(createElement(Listing, { items: [photo] }))

		await waitFor(() => {
			expect(sdk.readFileBytesRange).toHaveBeenCalledTimes(1)
		})
		expect(sdk.getItemInfo).toHaveBeenCalledTimes(1)
	})

	it("reads a photo's header once, bounded, and cancels it when the selection moves on", async () => {
		const photo = file("photo", 5_000_000, "photo.jpg", "image/jpeg")
		const view = renderListing([photo])

		await waitFor(() => {
			expect(sdk.readFileBytesRange).toHaveBeenCalledTimes(1)
		})
		expect(sdk.readFileBytesRange.mock.calls[0]?.slice(1, 3)).toEqual([0, 128 * 1024])

		const token = sdk.readFileBytesRange.mock.calls[0]?.[3]

		view.rerender(createElement(Listing, { items: [file("other", 10)] }))

		await waitFor(() => {
			expect(sdk.cancelPreviewDownload).toHaveBeenCalledWith(token)
		})
	})
})

describe("public link", () => {
	it("keeps the link and its copy button when a copy's fresh read of the status fails", async () => {
		const item = file("linked", 10)
		const link = { linkUuid: testUuid("link"), password: { type: "none" }, expiration: "never", downloadable: true, salt: "salt" }

		sdk.getFileLinkStatus.mockResolvedValueOnce(link as unknown as FilePublicLink)
		renderListing([item])

		const copy = await screen.findByRole("button", { name: "Copy link" })

		sdk.getFileLinkStatus.mockRejectedValueOnce(new Error("server error"))
		// Read too long ago for a copy to trust.
		queryClient.setQueryData(
			driveItemLinkStatusQueryKey(item.data.uuid),
			queryClient.getQueryData(driveItemLinkStatusQueryKey(item.data.uuid)),
			{ updatedAt: 1_000 }
		)
		await act(async () => {
			fireEvent.click(copy)
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(queryClient.getQueryState(driveItemLinkStatusQueryKey(item.data.uuid))?.status).toBe("error")
		expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy()
	})
})

describe("shared with", () => {
	const SHARED_OUT_ROOT = driveListingQueryKey({ variant: "sharedOut", uuid: null })
	const NOT_SHARED = "Not shared with anyone"

	function sharedWithFriend(label: string): SharedRootDirsAndFiles {
		return { dirs: [], files: [mockSharedFile({ uuid: testUuid(label), sharingRole: receiverRole(7, "friend@filen.io") })] }
	}

	async function select(view: ReturnType<typeof renderListing>, ...items: DriveItem[]): Promise<void> {
		view.rerender(createElement(Listing, { items }))
		await pastSettle()
	}

	it("reads the shares once for every item looked at, and again after an invalidation", async () => {
		const view = renderListing([])

		sdk.listSharedOutRoot.mockResolvedValue(sharedWithFriend("b"))

		await select(view, file("a", 10))
		expect(await screen.findByText(NOT_SHARED)).toBeTruthy()

		await select(view, file("b", 10))
		expect(await screen.findByText("friend@filen.io")).toBeTruthy()

		await select(view, file("c", 10))
		// Read for each item as it settles, so the last one has.
		await waitFor(() => {
			expect(sdk.getFileLinkStatus).toHaveBeenCalledTimes(3)
		})
		expect(sdk.listSharedOutRoot).toHaveBeenCalledTimes(1)

		await select(view)
		await queryClient.invalidateQueries({ queryKey: SHARED_OUT_ROOT })
		await select(view, file("a", 10))
		await waitFor(() => {
			expect(sdk.listSharedOutRoot).toHaveBeenCalledTimes(2)
		})
	})

	// A share made just before a reload marks the listing stale in memory only.
	it("reads shares restored from disk once this session, however recent", async () => {
		queryClient.setQueryData(SHARED_OUT_ROOT, [])
		sdk.listSharedOutRoot.mockResolvedValue(sharedWithFriend("a"))

		const view = renderListing([file("a", 10)])

		await pastSettle()
		expect(await screen.findByText("friend@filen.io")).toBeTruthy()

		await select(view, file("b", 10))
		await waitFor(() => {
			expect(sdk.getFileLinkStatus).toHaveBeenCalledTimes(2)
		})
		expect(sdk.listSharedOutRoot).toHaveBeenCalledTimes(1)
	})

	it("shows a trashed and restored item's recipients again", async () => {
		const item = file("a", 10)
		const view = renderListing([])

		sdk.listSharedOutRoot.mockResolvedValue(sharedWithFriend("a"))
		sdk.trashFile.mockResolvedValueOnce({ ...rawFile("a", 10), parent: "trash" })
		sdk.restoreFile.mockResolvedValueOnce(rawFile("a", 10))

		await select(view, item)
		expect(await screen.findByText("friend@filen.io")).toBeTruthy()
		await select(view)
		await trashItems([item])
		await restoreItems([item])
		expect(sdk.listSharedOutRoot).toHaveBeenCalledTimes(1)

		await select(view, item)
		expect(await screen.findByText("friend@filen.io")).toBeTruthy()
		expect(sdk.listSharedOutRoot).toHaveBeenCalledTimes(2)
	})

	it("reads again after an item was restored during a read, which may not list its share", async () => {
		const item = file("a", 10)
		const underWay = Promise.withResolvers<SharedRootDirsAndFiles>()
		const view = renderListing([])

		sdk.listSharedOutRoot.mockReturnValueOnce(underWay.promise)
		sdk.restoreFile.mockResolvedValueOnce(rawFile("a", 10))

		await select(view, file("b", 10))
		await waitFor(() => {
			expect(sdk.listSharedOutRoot).toHaveBeenCalledTimes(1)
		})
		await restoreItems([item])
		underWay.resolve({ dirs: [], files: [] })
		sdk.listSharedOutRoot.mockResolvedValue(sharedWithFriend("a"))

		await select(view, item)
		expect(await screen.findByText("friend@filen.io")).toBeTruthy()
		expect(sdk.listSharedOutRoot).toHaveBeenCalledTimes(2)
	})
})

describe("offline", () => {
	const UNAVAILABLE = "Unavailable offline"

	it("says each part no cache holds is unavailable instead of loading it", async () => {
		onlineManager.setOnline(false)

		const view = renderListing([file("a", 10)])

		await pastSettle()
		fireEvent.click(screen.getByRole("button", { name: "Show versions" }))

		for (const title of ["Public link", "Shared with", "Versions"]) {
			expect(screen.getByRole("heading", { name: title }).closest("section")?.textContent).toContain(UNAVAILABLE)
		}

		expect(screen.getByText("Location").nextElementSibling?.textContent).toBe(UNAVAILABLE)
		expect(screen.queryByRole("status")).toBeNull()

		view.rerender(createElement(Listing, { items: [directory("dir")] }))
		await pastSettle()
		expect(screen.getByText("Size").nextElementSibling?.textContent).toBe(UNAVAILABLE)
	})

	it("shows what is cached, and a spinner until the selection holds still", async () => {
		const item = file("a", 10)

		onlineManager.setOnline(false)
		queryClient.setQueryData(driveItemLinkStatusQueryKey(item.data.uuid), null)

		const view = renderListing([])

		view.rerender(createElement(Listing, { items: [item] }))

		expect(await screen.findByText("No public link")).toBeTruthy()
		expect(screen.queryByText(UNAVAILABLE)).toBeNull()
		expect(screen.getAllByRole("status").length).toBeGreaterThan(0)

		expect(await screen.findAllByText(UNAVAILABLE)).toHaveLength(2)
		expect(screen.getByText("No public link")).toBeTruthy()
	})
})

describe("several items", () => {
	it("counts them and totals the files with every directory size already known", async () => {
		const dir = directory("dir")

		queryClient.setQueryData(directorySizeQueryKey(dir.data.uuid), { size: 4096n, files: 1n, dirs: 0n })
		renderListing([file("a", 1024), file("b", 2048), dir])

		await waitFor(() => {
			expect(panel()).not.toBeNull()
		})
		expect(screen.getByText("3 items selected")).toBeTruthy()
		expect(screen.getByText(formatBytes(1024 + 2048 + 4096))).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Calculate" })).toBeNull()
		expect(sdk.getDirSize).not.toHaveBeenCalled()
	})

	it("reads an unknown directory size only on Calculate", async () => {
		const dir = directory("cold")

		sdk.getDirSize.mockResolvedValueOnce({ size: 1000n, files: 1n, dirs: 0n })
		renderListing([file("a", 24), dir])

		await waitFor(() => {
			expect(screen.getByText(`At least ${formatBytes(24)}`)).toBeTruthy()
		})
		await pastSettle()
		expect(sdk.getDirSize).not.toHaveBeenCalled()

		fireEvent.click(screen.getByRole("button", { name: "Calculate" }))

		await waitFor(() => {
			expect(screen.getByText(formatBytes(1024))).toBeTruthy()
		})
		expect(sdk.getDirSize).toHaveBeenCalledTimes(1)
	})
})
