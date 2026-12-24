// @vitest-environment happy-dom

// The Drive screen over stubbed listings: what its rows are keyed by, what a search does to the selection, and when it
// covers the rows with a spinner.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	drivePath: { type: "trash", uuid: null } as Record<string, unknown>,
	listing: { data: [] as unknown[], status: "success", fetchStatus: "idle", refetch: () => {} },
	search: {
		searchQuery: "",
		setSearchQuery: () => {},
		searchResults: [] as unknown[],
		searchResultPaths: new Map(),
		status: "idle",
		totalCount: 0,
		totalIsLowerBound: false,
		isCacheSearch: false
	},
	focused: true,
	list: null as { keys: string[]; loading: boolean } | null,
	canCreate: false,
	empty: null as { title: string; description?: string; action?: unknown } | null
}))

vi.mock("@filen/sdk-rs", () => ({}))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native", async () => ({ ...(await import("@/tests/mocks/reactNative")), ActivityIndicator: () => null }))
vi.mock("expo-router", () => ({ useIsFocused: () => mocks.focused }))
vi.mock("@/lib/cache", () => ({ default: { directoryUuidToAnySharedDirWithContext: new Map() } }))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => null }))
vi.mock("@/queries/socketSession", () => ({ socketCoveredRefetchOnMount: () => false }))
vi.mock("@/hooks/useDrivePath", () => ({ default: () => mocks.drivePath }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({}) }))
vi.mock("@/hooks/useViewLayout", () => ({ default: () => ({ layout: { width: 100 }, onLayout: () => {} }) }))
vi.mock("@/hooks/useClearSelectionOnFocusChange", () => ({ default: () => {} }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => EMPTY_BLOCKED_USERS }))
vi.mock("@/features/drive/queries/useDriveItems.query", () => ({ default: () => mocks.listing }))
vi.mock("@/features/drive/hooks/useDriveListingGapRefetch", () => ({ default: () => {} }))
vi.mock("@/features/drive/hooks/useDriveSearch", () => ({ useDriveSearch: () => mocks.search }))
vi.mock("@/features/drive/hooks/useSortedDriveItems", () => ({ useSortedDriveItems: ({ items }: { items: unknown[] }) => items }))
vi.mock("@/features/drive/hooks/useDriveHighlight", () => ({ useDriveHighlight: () => null }))
vi.mock("@/features/drive/hooks/useDriveUpload", () => ({ useDriveUpload: () => ({}) }))
vi.mock("@/features/drive/driveSortPreference", () => ({ useDriveSortPreference: () => ({ sort: "nameAsc" }) }))
vi.mock("@/features/drive/driveViewModePreference", () => ({ useDriveViewMode: () => ({ viewMode: "list" }) }))
vi.mock("@/features/drive/driveHiddenItems", () => ({ useHideHiddenItems: () => [false], useShowDotFilen: () => [true] }))
vi.mock("@/features/drive/dotFilenGuard", () => ({ rootDotFilenFilter: () => undefined, rootDotFilenLeads: () => undefined }))
vi.mock("@/features/drive/driveSelectors", () => ({ isPlainDrivePath: () => false, hiddenFilterAppliesTo: () => false }))
vi.mock("@/features/drive/utils", async importOriginal => ({
	getDriveEmptyState: (await importOriginal<typeof import("@/features/drive/utils")>()).getDriveEmptyState,
	resolveDriveSearchScopeName: () => null,
	filterDriveItemsBySearchQuery: (items: { data: { uuid: string } }[], query: string) =>
		query.trim() === "" ? items : items.filter(item => item.data.uuid.includes(query.trim()))
}))
vi.mock("@/features/drive/components/header", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item", () => ({ default: () => null }))
vi.mock("@/features/drive/components/item/gridItem", () => ({ default: () => null }))
vi.mock("@/features/drive/components/listFooter", () => ({ default: () => null }))
vi.mock("@/features/drive/components/driveCreateMenu", () => ({
	getDriveParent: () => null,
	canShowDriveCreateMenu: () => mocks.canCreate
}))
vi.mock("@/features/drive/store/useDriveClipboard.store", () => ({ default: () => null }))
vi.mock("@/features/offline/offlineSync", () => ({ default: {} }))
vi.mock("@/features/offline/components/syncErrorsHeaderRow", () => ({ default: () => null }))
vi.mock("@/components/lazyWrapper", () => ({ LazyWrapper: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/safeAreaView", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/listEmpty", () => ({
	default: (props: NonNullable<typeof mocks.empty>) => {
		mocks.empty = props

		return null
	},
	NoResultsEmpty: () => null,
	LoadErrorEmpty: () => null
}))
vi.mock("@/components/ui/button", () => ({ default: () => null }))
vi.mock("@/components/ui/menu", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: () => null }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/components/ui/virtualList", () => ({
	default: ({
		data,
		keyExtractor,
		loading,
		emptyComponent
	}: {
		data: DriveItem[]
		keyExtractor: (item: DriveItem) => string
		loading: boolean
		emptyComponent: () => ReactNode
	}) => {
		mocks.list = { keys: data.map(keyExtractor), loading }

		return data.length === 0 && !loading ? emptyComponent() : null
	}
}))

import { cleanup, render } from "@testing-library/react"
import { type ReactNode } from "react"
import { EMPTY_BLOCKED_USERS } from "@filen/shared"
import Drive from "@/features/drive/components"
import useDriveStore from "@/features/drive/store/useDrive.store"
import type { DriveItem } from "@/types"

function file(uuid: string): DriveItem {
	return { type: "file", data: { uuid } } as unknown as DriveItem
}

function sharedWith(uuid: string, id: bigint): DriveItem {
	return {
		type: "sharedRootFile",
		data: { uuid, sharingRole: { tag: "Receiver", inner: [{ id, email: `${id}@x.com` }] } }
	} as unknown as DriveItem
}

const alpha = file("alpha")
const beta = file("beta")
const cargo = file("cargo")
const elsewhere = file("elsewhere")
const search = mocks.search

function show(items: DriveItem[], query = ""): void {
	mocks.listing = { ...mocks.listing, data: items }
	mocks.search = { ...search, searchQuery: query }
	render(<Drive />)
}

const selected = () => useDriveStore.getState().selectedItems

beforeEach(() => {
	mocks.drivePath = { type: "trash", uuid: null }
	mocks.listing = { ...mocks.listing, data: [], status: "success" }
	mocks.search = search
	mocks.focused = true
	mocks.canCreate = false
	mocks.empty = null
	useDriveStore.getState().clearSelectedItems()
})

// No vitest globals, so testing-library's auto-cleanup never runs.
afterEach(() => {
	cleanup()
})

describe("row keys", () => {
	it("tell the rows of an item shared with several people apart", () => {
		mocks.drivePath = { type: "sharedOut", uuid: null }
		show([sharedWith("report", 1n), sharedWith("report", 2n), alpha])

		expect(mocks.list?.keys).toEqual(["report:1", "report:2", "alpha"])
	})
})

describe("a search that filters the listing", () => {
	beforeEach(() => {
		useDriveStore.getState().selectAllItems([alpha, cargo, elsewhere])
	})

	it("drops the rows it hid from the selection, and only those", () => {
		show([alpha, beta, cargo], "cargo")

		expect(selected()).toEqual([cargo, elsewhere])
	})

	it.each(["", "  "])("leaves the selection alone for the query '%s'", query => {
		show([alpha, beta, cargo], query)

		expect(selected()).toEqual([alpha, cargo, elsewhere])
	})

	it("leaves another screen's selection alone while unfocused", () => {
		mocks.focused = false
		show([alpha, beta, cargo], "cargo")

		expect(selected()).toEqual([alpha, cargo, elsewhere])
	})

	it("leaves it alone from a picker", () => {
		mocks.drivePath = { type: "drive", uuid: null, selectOptions: { id: "pick" } }
		show([alpha, beta, cargo], "cargo")

		expect(selected()).toEqual([alpha, cargo, elsewhere])
	})
})

describe("the spinner over the rows", () => {
	it("doesn't cover search results while the listing is still pending", () => {
		mocks.drivePath = { type: "drive", uuid: null }
		mocks.listing = { ...mocks.listing, status: "pending" }
		mocks.search = { ...search, searchQuery: "alp", searchResults: [alpha], status: "settled", totalCount: 1, isCacheSearch: true }
		render(<Drive />)

		expect(mocks.list).toEqual({ keys: ["alpha"], loading: false })
	})
})

describe("an empty directory", () => {
	it.each([
		["linked", null],
		["sharedIn", "dir"],
		["offline", "dir"]
	])("gets no upload hint where nothing can be created (%s/%s)", (type, uuid) => {
		mocks.drivePath = { type, uuid }
		show([])

		expect(mocks.empty).toMatchObject({ title: "folder_is_empty", description: undefined, action: undefined })
	})

	it("keeps the upload hint next to the Add button", () => {
		mocks.drivePath = { type: "drive", uuid: "dir" }
		mocks.canCreate = true
		show([])

		expect(mocks.empty).toMatchObject({ title: "folder_is_empty", description: "folder_is_empty_description" })
		expect(mocks.empty?.action).toBeDefined()
	})

	it("keeps a variant root's own description without an Add button", () => {
		show([])

		expect(mocks.empty).toMatchObject({ title: "trash_is_empty", description: "trash_is_empty_description", action: undefined })
	})
})
