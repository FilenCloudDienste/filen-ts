// @vitest-environment jsdom

// Drive while offline: a directory inside a marked tree that has no cached listing shows the offline store's entries,
// and a search also lists the stored entries its hits leave out. A browser never reads the store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type ReactElement, type ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { fromOfflineSection } from "@/features/offline/lib/offlineSection"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { Dir } from "@filen/sdk-rs"
import type { DesktopOfflineEntry, DesktopOfflineItem, DesktopOfflineSearchWithin } from "@filen/shared/desktop"

const {
	navigate,
	online,
	desktop,
	offline,
	marks,
	listingQuery,
	searchState,
	openStored,
	queryOptionCalls,
	offlineMargins,
	hiddenPref,
	route
} = vi.hoisted(() => ({
	navigate: vi.fn(() => Promise.resolve()),
	// What the route check says: nothing to report unless a test sets it.
	route: { current: null as { kind: "missing" } | null | undefined },
	online: { current: false },
	desktop: { present: true },
	offline: { items: vi.fn(), listDirectory: vi.fn(), search: vi.fn() },
	marks: {
		files: new Set<string>(),
		directories: new Set<string>(["marked", "inner"]),
		roots: new Set<string>(["marked"])
	},
	listingQuery: {
		current: {
			data: undefined as unknown[] | undefined,
			status: "pending",
			fetchStatus: "paused",
			isRefetchError: false,
			error: null as Error | null
		}
	},
	searchState: {
		current: {
			input: "",
			setInput: vi.fn(),
			active: false,
			results: [] as unknown[],
			parentPaths: new Map<string, string>(),
			total: 0n,
			status: "idle",
			clear: vi.fn()
		}
	},
	openStored: vi.fn(() => Promise.resolve()),
	queryOptionCalls: { directory: 0, search: 0, items: 0 },
	// Each offline table's rows margin in its scroller, in render order.
	offlineMargins: [] as number[],
	hiddenPref: { current: false }
}))

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	desktopBridge: () => (desktop.present ? { offline } : undefined),
	isDesktopApp: () => desktop.present
}))
vi.mock("@/features/offline/lib/offlineStore", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/offline/lib/offlineStore")>()),
	offlineMarks: () => (desktop.present ? marks : undefined),
	useOfflineMarks: () => (desktop.present ? marks : undefined),
	useOfflineHas: (set: keyof typeof marks, uuid: string) => desktop.present && marks[set].has(uuid)
}))
// Counts every read of the store a render asks for.
vi.mock("@/features/offline/queries/offline", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/offline/queries/offline")>()

	return {
		...actual,
		offlineItemsQueryOptions: () => {
			queryOptionCalls.items++

			return actual.offlineItemsQueryOptions()
		},
		offlineDirectoryQueryOptions: (uuid: string) => {
			queryOptionCalls.directory++

			return actual.offlineDirectoryQueryOptions(uuid)
		},
		offlineSearchQueryOptions: (...args: Parameters<typeof actual.offlineSearchQueryOptions>) => {
			queryOptionCalls.search++

			return actual.offlineSearchQueryOptions(...args)
		}
	}
})
vi.mock("@/features/openInApp/lib/openInApp", () => ({ openStoredInDefaultApp: openStored }))
vi.mock("@/features/offline/lib/offlineActions", () => ({ retryOffline: vi.fn(), unmarkOffline: vi.fn(), syncOfflineNow: vi.fn() }))
vi.mock("@/lib/virtualList", () => {
	// One engine for a list's life, as the real hook's.
	const handle = { scrollToIndex: () => undefined }

	return {
		useVirtualList: ({ count, scrollMargin }: { count: number; scrollMargin?: number }) => {
			offlineMargins.push(scrollMargin ?? 0)

			return {
				virtualItems: Array.from({ length: count }, (_, index) => ({ index, key: index, start: (scrollMargin ?? 0) + index * 40 })),
				totalSize: count * 40,
				handle
			}
		}
	}
})

vi.mock("@/features/shell/lib/windowBarSlot", () => ({ useWindowBarSlot: () => document.body }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", async () => {
	const { EMPTY_BLOCKED_USERS } = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")

	return { useBlockedUsers: () => EMPTY_BLOCKED_USERS }
})
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => online.current }))
vi.mock("@/features/drive/hooks/useDriveSearch", () => ({ useDriveSearch: () => searchState.current }))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: () => () => undefined, OUTSIDE_OVERLAYS: {} }))
vi.mock("@/features/audio/lib/audioEngine", () => ({ audioEngine: { enqueueAndPlay: vi.fn() } }))
vi.mock("@/features/drive/hooks/useDriveDirectorySizes", () => ({ useDriveDirectorySizes: () => undefined }))
vi.mock("@/features/drive/hooks/useMarqueeSelection", () => ({
	useMarqueeSelection: () => ({ rectStore: { get: () => null, subscribe: () => () => undefined }, onPointerDown: vi.fn() })
}))
vi.mock("@/features/drive/hooks/useDriveDialogHost", () => ({
	useDriveDialogHost: () => ({
		isDialogOpen: false,
		handleDialogAction: vi.fn(),
		handleEmptyTrash: vi.fn(),
		openPreview: vi.fn(),
		renderActiveDialog: () => null
	})
}))
vi.mock("@/features/drive/hooks/useDriveVirtualizer", () => ({
	useDriveVirtualizer: (items: unknown[]) => {
		const virtualList = {
			handle: { scrollToIndex: vi.fn() },
			totalSize: items.length * 40,
			virtualItems: items.map((_, index) => ({ index, key: index, start: index * 40 }))
		}

		return {
			setScrollElement: vi.fn(),
			scrollElement: null,
			columns: 1,
			list: virtualList,
			grid: virtualList,
			active: virtualList,
			registerRef: vi.fn(),
			itemRefs: { registerRef: vi.fn(), focusItem: vi.fn() }
		}
	}
}))
vi.mock("@/features/drive/components/breadcrumb", () => ({ Breadcrumb: () => null }))
vi.mock("@/features/drive/hooks/useDirectoryRoute", () => ({ useDirectoryRoute: () => route.current, invalidateDirectoryRoutes: vi.fn() }))
vi.mock("@/features/drive/components/sortMenu", () => ({ SortMenu: () => null }))
vi.mock("@/features/drive/components/viewModeToggle", () => ({ ViewModeToggle: () => null }))
vi.mock("@/features/drive/components/searchInput", () => ({ SearchInput: () => null }))
vi.mock("@/features/drive/components/emptyTrashButton", () => ({ EmptyTrashButton: () => null }))
vi.mock("@/components/loadingState", () => ({ LoadingState: () => null }))
vi.mock("@/features/drive/components/emptyState", () => ({ EmptyState: () => null }))
vi.mock("@/features/drive/components/newDirectory", () => ({ NewDirectoryDialog: () => null }))
vi.mock("@/features/drive/components/uploadMenu", () => ({
	NewMenu: () => null,
	UploadContextMenu: (props: { render: ReactElement }) => props.render
}))
vi.mock("@/features/drive/components/uploadDropzone", () => ({
	UploadDropzone: (props: { children: ReactNode }) => props.children
}))
vi.mock("@/features/drive/components/driveRow", () => ({
	DriveRow: (props: { item: { data: { uuid: string; meta?: { data?: { name?: string } } } } }) =>
		createElement("div", { "data-testid": "drive-row", "data-uuid": props.item.data.uuid }, props.item.data.uuid)
}))
vi.mock("@/features/drive/components/driveTile", () => ({ DriveTile: () => null }))
vi.mock("@/features/drive/components/bulkActionBar", () => ({ BulkActionBar: () => null }))
vi.mock("@/queries/driveRoot", async importOriginal => ({
	...(await importOriginal<typeof import("@/queries/driveRoot")>()),
	useDriveRootUuidQuery: () => ({ data: "root-uuid" })
}))
vi.mock("@/features/drive/queries/drive", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/queries/drive")>()),
	useDirectoryListingQuery: () => ({ ...listingQuery.current, refetch: vi.fn() }),
	useSortPreferencesQuery: () => ({ data: undefined, refetch: vi.fn() }),
	useViewModePreferencesQuery: () => ({ data: undefined, refetch: vi.fn() }),
	useHideHiddenItemsPreferenceQuery: () => ({ data: hiddenPref.current, refetch: vi.fn() }),
	useHiddenDotFilenRoot: () => null,
	useDirectoryNamesQuery: () => ({ status: "pending", data: undefined, error: null })
}))

import "@/lib/i18n"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { DirectoryListing } from "@/features/drive/components/directoryListing"
import { testUuid } from "@/tests/support/uuid"
import { queryClient as appQueryClient } from "@/queries/client"
import { driveNamesQueryKey } from "@/features/drive/queries/drive"

// The host's search over `stored`: scoped to `within` before the limit, as the store does it.
function hostSearch(stored: DesktopOfflineEntry[]) {
	return (_query: string, limit: number, within: DesktopOfflineSearchWithin | null) =>
		Promise.resolve({
			ok: true,
			value: stored
				.filter(
					one =>
						within === null ||
						(one.root === within.root && (within.path === "" ? one.path !== "" : one.path.startsWith(`${within.path}/`)))
				)
				.slice(0, limit)
		})
}

function entry(overrides: Partial<DesktopOfflineEntry> & Pick<DesktopOfflineEntry, "uuid" | "name" | "kind">): DesktopOfflineEntry {
	return {
		root: "marked",
		parentUuid: "marked",
		path: overrides.name,
		size: 10,
		mime: null,
		lastModified: null,
		created: null,
		timestamp: 0,
		color: null,
		stableUuid: null,
		stored: true,
		...overrides
	}
}

const ITEMS: DesktopOfflineItem[] = [
	{
		uuid: "marked",
		kind: "directory",
		scope: "own",
		name: "Marked",
		parentUuid: null,
		markedAt: 0,
		state: "ready",
		error: null,
		size: 20,
		files: 1,
		storedFiles: 1,
		stableUuid: null
	}
]

function dir(label: string): DriveItem {
	const value: Dir = {
		uuid: testUuid(label),
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: label } }
	}

	return narrowItem(value)
}

let client: QueryClient

function renderListing(variant: DriveVariant, splat: string) {
	client = new QueryClient()

	return render(createElement(QueryClientProvider, { client }, createElement(DirectoryListing, { variant, splat })))
}

// Lets the store's reads settle and their observers render them.
async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

function offlineRowUuids(): (string | undefined)[] {
	return screen
		.queryAllByRole("option")
		.map(row => row.dataset["uuid"])
		.filter(uuid => uuid !== undefined)
}

beforeEach(() => {
	route.current = null
	desktop.present = true
	online.current = false
	listingQuery.current = { data: undefined, status: "pending", fetchStatus: "paused", isRefetchError: false, error: null }
	searchState.current = { ...searchState.current, input: "", active: false, results: [], total: 0n, status: "idle" }
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
	offline.items.mockResolvedValue({ ok: true, value: ITEMS })
	offline.listDirectory.mockResolvedValue({
		ok: true,
		value: [entry({ uuid: "inner", name: "Inner", kind: "directory" }), entry({ uuid: "doc", name: "Doc.txt", kind: "file" })]
	})
	offline.search.mockResolvedValue({ ok: true, value: [] })
	queryOptionCalls.items = 0
	queryOptionCalls.directory = 0
	queryOptionCalls.search = 0
	offlineMargins.length = 0
	hiddenPref.current = false
	appQueryClient.clear()
})

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("DirectoryListing offline", () => {
	it("offline with no cached listing inside a marked tree shows the store's entries", async () => {
		renderListing("drive", "marked")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["inner", "doc"])
		})
		expect(offline.listDirectory).toHaveBeenCalledWith("marked")
		expect(screen.queryByText("Unavailable offline")).toBeNull()

		// A file opens through Open in default app.
		fireEvent.doubleClick(screen.getByText("Doc.txt"))
		expect(openStored).toHaveBeenCalledWith(expect.objectContaining({ uuid: "doc" }))
	})

	it("a listing that failed before the app knew it was offline shows the store's entries, not the error", async () => {
		listingQuery.current = {
			data: undefined,
			status: "error",
			fetchStatus: "idle",
			isRefetchError: false,
			error: new Error("network unreachable")
		}
		renderListing("drive", "marked")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["inner", "doc"])
		})

		// Online again, the error is the listing's own.
		cleanup()
		online.current = true
		renderListing("drive", "marked")
		await settle()
		expect(offlineRowUuids()).toEqual([])
	})

	it("a directory in the fallback opens the next level inside Drive", async () => {
		renderListing("drive", "a/marked")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["inner", "doc"])
		})
		fireEvent.doubleClick(screen.getByText("Inner"))
		expect(navigate).toHaveBeenCalledWith({ to: "/drive/$", params: { _splat: "a/marked/inner" } })
		// The level opened names itself (breadcrumb, search box) from the row, with no request.
		expect(appQueryClient.getQueryData(driveNamesQueryKey("drive", "inner"))).toBe("Inner")

		cleanup()
		navigate.mockClear()
		renderListing("sharedIn", "marked")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["inner", "doc"])
		})
		fireEvent.doubleClick(screen.getByText("Inner"))
		expect(navigate).toHaveBeenCalledWith({ to: "/shared-in/$", params: { _splat: "marked/inner" } })
		expect(appQueryClient.getQueryData(driveNamesQueryKey("sharedIn", "inner"))).toBe("Inner")

		// Shared by me lists the user's own items: a marked one falls back as in Drive.
		cleanup()
		navigate.mockClear()
		renderListing("sharedOut", "marked")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["inner", "doc"])
		})
		expect(screen.queryByText("Unavailable offline")).toBeNull()
		fireEvent.doubleClick(screen.getByText("Inner"))
		expect(navigate).toHaveBeenCalledWith({ to: "/shared-out/$", params: { _splat: "marked/inner" } })
		expect(appQueryClient.getQueryData(driveNamesQueryKey("sharedOut", "inner"))).toBe("Inner")
	})

	it("the fallback leaves out hidden entries when hidden items are hidden", async () => {
		hiddenPref.current = true
		offline.listDirectory.mockResolvedValue({
			ok: true,
			value: [entry({ uuid: "dot", name: ".secret", kind: "file" }), entry({ uuid: "doc", name: "Doc.txt", kind: "file" })]
		})
		renderListing("drive", "marked")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["doc"])
		})

		// Inside a hidden directory its children show: they hide by their own name, as the listing's rows do.
		cleanup()
		offline.listDirectory.mockResolvedValue({
			ok: true,
			value: [entry({ uuid: "doc", name: "Doc.txt", kind: "file", parentUuid: "inner", path: ".config/Doc.txt" })]
		})
		renderListing("drive", "marked/inner")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["doc"])
		})
	})

	it("the fallback says everything is hidden, not empty, when it left out every entry", async () => {
		hiddenPref.current = true
		offline.listDirectory.mockResolvedValue({
			ok: true,
			value: [entry({ uuid: "env", name: ".env", kind: "file" }), entry({ uuid: "git", name: ".git", kind: "directory" })]
		})
		renderListing("drive", "marked")
		expect(await screen.findByText("Everything here is hidden")).toBeTruthy()
		expect(screen.queryByText("This directory is empty")).toBeNull()
		expect(offlineRowUuids()).toEqual([])

		cleanup()
		offline.listDirectory.mockResolvedValue({ ok: true, value: [] })
		renderListing("drive", "marked")
		expect(await screen.findByText("This directory is empty")).toBeTruthy()
		expect(screen.queryByText("Everything here is hidden")).toBeNull()
	})

	it("offline search inside a hidden directory hides only by the path below it", async () => {
		hiddenPref.current = true
		offline.listDirectory.mockResolvedValue({
			ok: true,
			value: [entry({ uuid: "child", name: "Child", kind: "directory", parentUuid: "inner", path: ".config/Child" })]
		})
		offline.search.mockImplementation(
			hostSearch([
				entry({ uuid: "shown", name: "note", kind: "file", path: ".config/Child/note" }),
				entry({ uuid: "dotted", name: "note", kind: "file", path: ".config/.cache/note" }),
				entry({ uuid: "dotname", name: ".note", kind: "file", path: ".config/.note" })
			])
		)
		listingQuery.current = { data: [], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: "note", active: true, results: [], total: 0n, status: "settled" }
		renderListing("drive", "marked/inner")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["shown"])
		})
	})

	it("whole-store offline search hides a marked hidden item and everything below it by the item's own name", async () => {
		hiddenPref.current = true
		offline.items.mockResolvedValue({
			ok: true,
			value: [...ITEMS, { ...ITEMS[0], uuid: "ssh", name: ".ssh" } as DesktopOfflineItem]
		})
		offline.search.mockImplementation(
			hostSearch([
				entry({ uuid: "ssh", name: ".ssh", kind: "directory", root: "ssh", path: "" }),
				entry({ uuid: "key", name: "id_rsa", kind: "file", root: "ssh", parentUuid: "ssh", path: "id_rsa" }),
				entry({ uuid: "kept", name: "id_rsa", kind: "file", path: "id_rsa" })
			])
		)
		listingQuery.current = { data: [], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: "s", active: true, results: [], total: 0n, status: "settled" }
		renderListing("drive", "")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["kept"])
		})
	})

	it("keys pressed in the merged offline section are the section's, never Drive's selection's", async () => {
		offline.search.mockResolvedValue({ ok: true, value: [entry({ uuid: "extra", name: "extra.txt", kind: "file" })] })
		listingQuery.current = { data: [], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: "ex", active: true, results: [dir("hit")], total: 1n, status: "settled" }
		renderListing("drive", "")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["extra"])
		})

		const section = screen.getByRole("region", { name: "Also available offline" })
		const seen: boolean[] = []
		const listener = (event: KeyboardEvent): void => {
			seen.push(fromOfflineSection(event))
		}

		document.addEventListener("keydown", listener)
		fireEvent.keyDown(within(section).getAllByRole("option")[0] ?? section, { key: "i", metaKey: true })
		fireEvent.keyDown(screen.getAllByTestId("drive-row")[0] ?? document.body, { key: "i", metaKey: true })
		document.removeEventListener("keydown", listener)

		expect(seen).toEqual([true, false])
	})

	it("offline outside any marked tree shows Unavailable offline", async () => {
		renderListing("drive", "elsewhere")
		await settle()
		expect(screen.getByText("Unavailable offline")).toBeTruthy()
		expect(offline.listDirectory).not.toHaveBeenCalled()
	})

	it("says Unavailable offline, not a spinner, while the route is still being checked offline", async () => {
		route.current = undefined
		renderListing("drive", "elsewhere")
		await settle()
		expect(screen.getByText("Unavailable offline")).toBeTruthy()
	})

	it("a cached listing renders its own rows offline", async () => {
		listingQuery.current = { data: [dir("cached")], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		renderListing("drive", "marked")
		await settle()
		expect(screen.getAllByTestId("drive-row").map(row => row.dataset["uuid"])).toEqual([testUuid("cached")])
		expect(offline.listDirectory).not.toHaveBeenCalled()
		expect(offlineRowUuids()).toEqual([])
	})

	it("offline search shows the cache hits and the store hits not among them", async () => {
		offline.search.mockResolvedValue({
			ok: true,
			value: [
				entry({ uuid: testUuid("hit"), name: "hit", kind: "directory" }),
				entry({ uuid: "extra", name: "extra.txt", kind: "file" })
			]
		})
		listingQuery.current = { data: [], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: " ex ", active: true, results: [dir("hit")], total: 1n, status: "settled" }
		renderListing("drive", "")

		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["extra"])
		})
		expect(offline.search).toHaveBeenCalledWith("ex", expect.any(Number), null)
		// Outside a marked tree no directory is read for the scope, not even a disabled empty one.
		expect(client.getQueryCache().findAll({ queryKey: ["offline", "directory"] })).toEqual([])
		expect(screen.getAllByTestId("drive-row").map(row => row.dataset["uuid"])).toEqual([testUuid("hit")])

		// The second section follows the listbox in its scroller, its rows below the hits (40), its heading (40) and its
		// column header (32).
		const section = screen.getByRole("region", { name: "Also available offline" })
		const listbox = screen.getByRole("listbox", { name: "Directory contents" })
		expect(listbox.contains(section)).toBe(false)
		expect(listbox.parentElement?.contains(section)).toBe(true)
		expect(within(section).getByText("extra.txt")).toBeTruthy()
		expect(offlineMargins.at(-1)).toBe(112)

		// A press on the scroller's own space below the section keeps the keys in the listbox, scrolling nothing.
		const scroller = listbox.parentElement

		if (scroller === null) {
			throw new Error("no scroller")
		}

		const focus = vi.spyOn(listbox, "focus")

		expect(fireEvent.mouseDown(scroller)).toBe(false)
		expect(document.activeElement).toBe(listbox)
		expect(focus).toHaveBeenCalledWith({ preventScroll: true })
		// A press inside the section is its own.
		fireEvent.mouseDown(section)
		expect(focus).toHaveBeenCalledOnce()

		// With no cache hits, the store's hits stand in for No results.
		cleanup()
		searchState.current = { ...searchState.current, results: [], total: 0n }
		renderListing("drive", "")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual([testUuid("hit"), "extra"])
		})
		expect(screen.queryByRole("listbox", { name: "Directory contents" })).toBeNull()

		// A directory hit opens in the Offline section and ends the search, as Drive's own hits do.
		fireEvent.doubleClick(screen.getByText("hit"))
		expect(searchState.current.clear).toHaveBeenCalled()
		expect(navigate).toHaveBeenCalledWith({ to: "/offline/$uuid", params: { uuid: testUuid("hit") }, search: { name: "hit" } })
	})

	it("offline search shows the store hits while the SDK search is still warming or searching", async () => {
		offline.search.mockResolvedValue({ ok: true, value: [entry({ uuid: "extra", name: "extra.txt", kind: "file" })] })
		listingQuery.current = { data: [], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: "ex", active: true, results: [], total: 0n, status: "warming" }
		renderListing("drive", "")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["extra"])
		})

		cleanup()
		searchState.current = { ...searchState.current, status: "searching-empty" }
		renderListing("drive", "")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["extra"])
		})
		expect(screen.queryByText("Still searching…")).toBeNull()

		// With no store hits, the spinner stays.
		cleanup()
		offline.search.mockResolvedValue({ ok: true, value: [] })
		renderListing("drive", "")
		await settle()
		await settle()
		expect(offlineRowUuids()).toEqual([])
		expect(screen.getByText("Still searching…")).toBeTruthy()
	})

	it("inside a marked tree, offline search keeps the store hits below the searched directory", async () => {
		offline.listDirectory.mockImplementation((uuid: string) =>
			Promise.resolve({
				ok: true,
				value:
					uuid === "inner"
						? [entry({ uuid: "child", name: "Child", kind: "directory", parentUuid: "inner", path: "Inner/Child" })]
						: [entry({ uuid: "inner", name: "Inner", kind: "directory" })]
			})
		)
		offline.search.mockImplementation(
			hostSearch([
				entry({ uuid: "below", name: "note below", kind: "file", path: "Inner/Child/note below" }),
				entry({ uuid: "beside", name: "note beside", kind: "file", path: "Innerish/note beside" }),
				entry({ uuid: "elsewhere", name: "note elsewhere", kind: "file", root: "other", path: "note elsewhere" })
			])
		)
		listingQuery.current = { data: [], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: "note", active: true, results: [], total: 0n, status: "settled" }
		renderListing("drive", "marked/inner")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["below"])
		})
		// The host scopes the search before its limit, asked for with the searched directory's place in the store.
		expect(offline.search).toHaveBeenLastCalledWith("note", expect.any(Number), { root: "marked", path: "Inner" })

		// At a marked item itself: everything of that item but the item.
		cleanup()
		renderListing("drive", "marked")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["below", "beside"])
		})

		// Outside any marked tree: the whole store.
		cleanup()
		renderListing("drive", "elsewhere")
		await waitFor(() => {
			expect(offlineRowUuids()).toEqual(["below", "beside", "elsewhere"])
		})
	})

	it("online search is untouched", async () => {
		online.current = true
		listingQuery.current = { data: [], status: "success", fetchStatus: "idle", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: "ex", active: true, results: [dir("hit")], total: 1n, status: "settled" }
		renderListing("drive", "")
		await settle()
		expect(screen.getAllByTestId("drive-row").map(row => row.dataset["uuid"])).toEqual([testUuid("hit")])
		expect(screen.queryByRole("region", { name: "Also available offline" })).toBeNull()
		expect(queryOptionCalls.search).toBe(0)
		expect(offline.search).not.toHaveBeenCalled()
	})

	it("a browser never reads the store", async () => {
		desktop.present = false
		renderListing("drive", "marked")
		await settle()
		expect(screen.getByText("Unavailable offline")).toBeTruthy()

		cleanup()
		listingQuery.current = { data: [], status: "success", fetchStatus: "paused", isRefetchError: false, error: null }
		searchState.current = { ...searchState.current, input: "ex", active: true, results: [], total: 0n, status: "settled" }
		renderListing("drive", "")
		await settle()
		expect(screen.getByText("No matches")).toBeTruthy()
		expect(queryOptionCalls).toEqual({ directory: 0, search: 0, items: 0 })
		expect(client.getQueryCache().findAll({ queryKey: ["offline"] })).toEqual([])
	})
})
