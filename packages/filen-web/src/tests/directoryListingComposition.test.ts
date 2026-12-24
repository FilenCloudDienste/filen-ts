// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Dir, File, SharedFile, SharedRootDir, SharingRole } from "@filen/sdk-rs"
import type { SharingRoleLike } from "@filen/shared"

// Every ingredient below is exhaustively tested as a function (directoryListing.test.ts, hiddenItems.test.ts,
// preferences.test.ts). What is NOT tested anywhere is that the listing COMBINES them correctly: which
// variant gets the blocked filter, which gets the hide filter, when writing is disabled, and which
// selection purges actually run. Those decisions live only in the component, so this file renders it with
// its data sources stubbed and its presentational children reduced to prop probes.

const {
	navigate,
	useBlockedUsers,
	useIsOnline,
	searchState,
	useAction,
	handleDialogAction,
	virtualizerItems,
	useDriveDirectorySizes,
	EmptyState,
	useDirectoryRoute,
	dialogHostParams,
	uploadFileSet
} = vi.hoisted(() => ({
	navigate: vi.fn(),
	uploadFileSet: vi.fn(),
	// What the My Drive route names; null (nothing to report) unless a test sets it.
	useDirectoryRoute: vi.fn<(...args: unknown[]) => unknown>(() => null),
	useDriveDirectorySizes: vi.fn(),
	EmptyState: vi.fn((_props: { action?: ReactNode }) => null),
	useAction: vi.fn<(...args: unknown[]) => () => void>(() => () => undefined),
	handleDialogAction: vi.fn(),
	// What the listing asked of its dialog host.
	dialogHostParams: vi.fn(),
	// Every items array the listing hands its virtualizer, in render order.
	virtualizerItems: [] as unknown[],
	useBlockedUsers: vi.fn(),
	useIsOnline: vi.fn(() => true),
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
	}
}))

// The bulk bar portals into the shell's bar slot, which this file renders no shell for.
vi.mock("@/features/shell/lib/windowBarSlot", () => ({ useWindowBarSlot: () => document.body }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ useBlockedUsers }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline }))
vi.mock("@/features/drive/hooks/useDriveSearch", () => ({ useDriveSearch: () => searchState.current }))
// Document-level keymap registration needs the app's hotkeys provider; the listing's shortcut bodies are
// not this file's subject.
vi.mock("@/lib/keymap/useAction", () => ({ useAction, OUTSIDE_OVERLAYS: {} }))
vi.mock("@/features/audio/lib/audioEngine", () => ({ audioEngine: { enqueueAndPlay: vi.fn() } }))
vi.mock("@/features/drive/hooks/useDriveDirectorySizes", () => ({ useDriveDirectorySizes }))
vi.mock("@/features/drive/hooks/useMarqueeSelection", () => ({
	useMarqueeSelection: () => ({ rectStore: { get: () => null, subscribe: () => () => undefined }, onPointerDown: vi.fn() })
}))
vi.mock("@/features/drive/hooks/useDriveDialogHost", () => ({
	useDriveDialogHost: (params: unknown) => {
		dialogHostParams(params)

		return {
			isDialogOpen: false,
			handleDialogAction,
			handleEmptyTrash: vi.fn(),
			openPreview: vi.fn(),
			renderActiveDialog: () => null
		}
	}
}))

// jsdom measures every element at 0px, so the real virtualizer would render no rows at all. This stub
// keeps the mapping the component actually decides — WHICH items reach the listbox — observable.
vi.mock("@/features/drive/hooks/useDriveVirtualizer", () => ({
	useDriveVirtualizer: (items: { data: { uuid: string } }[]) => {
		virtualizerItems.push(items)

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

// Presentational children reduced to probes: each renders only what the listing DECIDED for it.
vi.mock("@/features/drive/components/breadcrumb", () => ({ Breadcrumb: () => null }))
vi.mock("@/features/drive/hooks/useDirectoryRoute", () => ({ useDirectoryRoute, invalidateDirectoryRoutes: vi.fn() }))
vi.mock("@/features/drive/components/directoryGoneState", () => ({
	DirectoryGoneState: ({ state }: { state: { kind: string } }) =>
		createElement("div", { "data-testid": "route-gone", "data-kind": state.kind })
}))
vi.mock("@/features/drive/components/sortMenu", () => ({ SortMenu: () => null }))
vi.mock("@/features/drive/components/viewModeToggle", () => ({ ViewModeToggle: () => null }))
vi.mock("@/features/drive/components/searchInput", () => ({
	SearchInput: (props: { value: string; onChange: (value: string) => void }) =>
		createElement("input", {
			"data-testid": "search-input",
			value: props.value,
			onChange: (event: { target: { value: string } }) => {
				props.onChange(event.target.value)
			}
		})
}))
vi.mock("@/features/drive/components/emptyTrashButton", () => ({
	EmptyTrashButton: () => createElement("div", { "data-testid": "empty-trash" })
}))
vi.mock("@/components/loadingState", () => ({ LoadingState: () => null }))
vi.mock("@/features/drive/components/emptyState", () => ({ EmptyState }))
vi.mock("@/features/drive/components/newDirectory", () => ({
	// The listing's destination host mounts its name dialog; closed, it renders nothing.
	NewDirectoryDialog: () => null
}))
vi.mock("@/features/drive/components/uploadMenu", () => ({
	NewMenu: (props: { disabled?: boolean; shortcut?: boolean }) =>
		createElement("div", {
			"data-testid": "new-menu",
			"data-disabled": String(props.disabled === true),
			"data-shortcut": String(props.shortcut !== false)
		}),
	// Keeps the surface it wraps (the listbox, or the empty-listing placeholder) and exposes its open hook.
	UploadContextMenu: (props: { disabled?: boolean; render: ReactElement; onOpen: () => void }) =>
		createElement(
			"div",
			{ "data-testid": "background-menu", "data-disabled": String(props.disabled === true) },
			props.render,
			createElement("button", { "data-testid": "background-menu-open", onClick: props.onOpen })
		)
}))
vi.mock("@/features/drive/lib/uploadDrop", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/uploadDrop")>()),
	uploadFileSet
}))
vi.mock("@/features/drive/components/listingDropSurface", () => ({
	ListingDropSurface: (props: { disabled: boolean; children: ReactNode }) =>
		createElement("div", { "data-testid": "drop-surface", "data-disabled": String(props.disabled) }, props.children)
}))
vi.mock("@/features/drive/components/uploadDropzone", () => ({
	UploadDropzone: (props: { disabled?: boolean; children: ReactNode }) =>
		createElement("div", { "data-testid": "upload-dropzone", "data-disabled": String(props.disabled === true) }, props.children)
}))
vi.mock("@/features/drive/components/driveRow", async () => {
	const { shareIdentityFromRole } = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")

	return {
		DriveRow: (props: {
			item: { data: { uuid: string; decryptedMeta?: { name?: string } | null; sharingRole?: SharingRoleLike } }
			selected: boolean
		}) =>
			createElement(
				"div",
				{
					"data-testid": "row",
					"data-uuid": props.item.data.uuid,
					"data-receiver": shareIdentityFromRole(props.item.data.sharingRole)?.email ?? "",
					"data-selected": String(props.selected)
				},
				props.item.data.decryptedMeta?.name ?? ""
			)
	}
})
vi.mock("@/features/drive/components/driveTile", () => ({ DriveTile: () => null }))
vi.mock("@/features/drive/components/bulkActionBar", async () => {
	const { shareIdentityFromRole } = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")

	return {
		BulkActionBar: (props: {
			selectedItems: {
				data: { uuid: string; decryptedMeta?: { name?: string } | null; sharingRole?: SharingRoleLike }
			}[]
		}) =>
			createElement(
				"div",
				{
					"data-testid": "bulk-bar",
					"data-receivers": props.selectedItems.map(item => shareIdentityFromRole(item.data.sharingRole)?.email ?? "").join("|")
				},
				props.selectedItems.map(item => item.data.decryptedMeta?.name ?? item.data.uuid).join("|")
			)
	}
})

const { listingQuery, hiddenPref } = vi.hoisted(() => ({
	listingQuery: { current: { data: [] as unknown[] | undefined, status: "success", isRefetchError: false, error: null as Error | null } },
	hiddenPref: { current: false }
}))

// The session's drive root, read from the worker in the app.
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
import { deriveBlockedUsers, EMPTY_BLOCKED_USERS } from "@filen/shared"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { DirectoryListing } from "@/features/drive/components/directoryListing"
import { NewMenu } from "@/features/drive/components/uploadMenu"
import { testUuid } from "@/tests/support/uuid"
import { receiverRole, sharerRole } from "@/tests/fixtures/sdk"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { makeTransfer } from "@/tests/fixtures/transfers"

function mockDir(name: string, uuid = testUuid(name)): Dir {
	return {
		uuid,
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	}
}

function mockFile(name: string, uuid = testUuid(name)): File {
	return {
		uuid,
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name, mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		}
	}
}

function mockSharedRootDir(name: string, role: SharingRole): SharedRootDir {
	return {
		inner: { uuid: testUuid(name), color: "default", timestamp: 1_700_000_000_000n, meta: { type: "decoded", data: { name } } },
		sharingRole: role,
		writeAccess: true
	}
}

function mockSharedFile(name: string, role: SharingRole): SharedFile {
	return {
		uuid: testUuid(name),
		size: 2_048n,
		region: "de-1",
		bucket: "filen-1",
		chunks: 2n,
		timestamp: 1_700_000_000_000n,
		meta: {
			type: "decoded",
			data: { name, mime: "application/pdf", modified: 1_700_000_000_000n, size: 2_048n, key: "k", version: 2 }
		},
		sharingRole: role,
		sharedTag: true,
		canMakeThumbnail: false
	}
}

const BLOCKED_ROLE = sharerRole(10, "blocked@x.com")
const OK_ROLE = sharerRole(20, "ok@x.com")
const blockedUsers = deriveBlockedUsers([{ userId: 10n, email: "blocked@x.com" }])

function renderListing(options: { variant?: DriveVariant; splat?: string; items?: DriveItem[] } = {}) {
	const variant = options.variant ?? "drive"
	const splat = options.splat ?? ""

	listingQuery.current = { ...listingQuery.current, data: options.items ?? listingQuery.current.data }

	const rendered = render(createElement(DirectoryListing, { variant, splat }))

	return {
		...rendered,
		// The listing's own [variant, splat] navigation reset clears the selection on mount, so a
		// selection under test is made AFTER it — exactly as a user click would.
		select: (items: DriveItem[]) => {
			act(() => {
				useDriveStore.setState({ selectedItems: items })
			})
		},
		// Re-renders in place after a mocked data source changed (the blocked set landing, the hide
		// preference flipping, a search push) — the effect deps those feed are what the purges key on.
		refresh: () => {
			rendered.rerender(createElement(DirectoryListing, { variant, splat }))
		}
	}
}

function renderedNames(): string[] {
	return screen.queryAllByTestId("row").map(row => row.textContent)
}

function writeSurfaceStates(): Record<string, string> {
	return {
		newMenu: screen.getByTestId("new-menu").getAttribute("data-disabled") ?? "",
		dropzone: screen.getByTestId("upload-dropzone").getAttribute("data-disabled") ?? "",
		// Absent while the listing itself is (a loading or error state has no empty space of its own).
		backgroundMenu: screen.queryByTestId("background-menu")?.getAttribute("data-disabled") ?? "absent"
	}
}

beforeEach(() => {
	vi.clearAllMocks()
	useIsOnline.mockReturnValue(true)
	useDirectoryRoute.mockReturnValue(null)
	useBlockedUsers.mockReturnValue(EMPTY_BLOCKED_USERS)
	listingQuery.current = { data: [], status: "success", isRefetchError: false, error: null }
	hiddenPref.current = false
	searchState.current = { ...searchState.current, active: false, results: [], total: 0n, status: "idle" }
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
	virtualizerItems.length = 0
})

afterEach(cleanup)

// The last options each key was registered with.
function keyEnabled(id: string): unknown {
	const call = useAction.mock.calls.findLast(args => args[0] === id)
	const options = call?.[2]

	return typeof options === "object" && options !== null && "enabled" in options ? options.enabled : undefined
}

// The keys whose entries offline disables are off with them, so the palette leaves them out; the rest stay.
describe("DirectoryListing — keys offline", () => {
	it("turns the network keys off offline and back on online, leaving local ones and Mod+S alone", () => {
		const gated = [
			"drive.rename",
			"drive.color",
			"drive.copyLink",
			"drive.copyTo",
			"drive.share",
			"drive.trash",
			"drive.restore",
			"drive.deletePermanently",
			"drive.toggleFavorite",
			"drive.move",
			"drive.openContainingDirectory"
		]
		const view = renderListing({ items: [narrowItem(mockDir("Documents"))] })

		for (const id of gated) {
			expect(keyEnabled(id), id).toBe(true)
		}

		useIsOnline.mockReturnValue(false)
		view.refresh()

		for (const id of gated) {
			expect(keyEnabled(id), id).toBe(false)
		}

		expect(keyEnabled("drive.versions")).not.toBe(false)
		expect(keyEnabled("drive.info")).not.toBe(false)
		expect(keyEnabled("drive.download")).not.toBe(false)

		useIsOnline.mockReturnValue(true)
		view.refresh()

		for (const id of gated) {
			expect(keyEnabled(id), id).toBe(true)
		}
	})
})

// One gate feeds New directory, Upload, the drop target and the empty-space upload menu — a listing with
// no confirmed write target (or no connection) must offer none of them.
describe("DirectoryListing — route check (My Drive)", () => {
	const splat = `${testUuid("a")}/${testUuid("b")}`

	it("shows the in-trash state for a trashed directory, listing and writing nothing", () => {
		useDirectoryRoute.mockReturnValue({ kind: "trashed", dir: mockDir("a") })
		renderListing({ splat, items: [narrowItem(mockDir("Documents"))] })

		expect(screen.getByTestId("route-gone").getAttribute("data-kind")).toBe("trashed")
		expect(renderedNames()).toEqual([])
		expect(writeSurfaceStates()).toMatchObject({ newMenu: "true", dropzone: "true" })
	})

	it("shows the no-longer-exists state for a gone directory", () => {
		useDirectoryRoute.mockReturnValue({ kind: "missing" })
		renderListing({ splat })

		expect(screen.getByTestId("route-gone").getAttribute("data-kind")).toBe("missing")
	})

	it("lists and writes nothing while the route is still being checked", () => {
		useDirectoryRoute.mockReturnValue(undefined)
		renderListing({ splat, items: [narrowItem(mockDir("Documents"))] })

		expect(renderedNames()).toEqual([])
		expect(writeSurfaceStates()).toMatchObject({ newMenu: "true", dropzone: "true" })
	})

	// Its rows may still be cached, from before it went to the trash.
	it("takes no pasted file and no dragged item for a directory that is not known to be there", () => {
		const pasteFile = () => {
			const file = new globalThis.File(["x"], "pasted.txt")

			fireEvent.paste(document.body, {
				clipboardData: { files: [file], items: [{ kind: "file", getAsFile: () => file, webkitGetAsEntry: () => null }] }
			})
		}
		const items = [narrowItem(mockDir("Documents"))]

		for (const verdict of [
			{ kind: "trashed", dir: mockDir("a") },
			{ kind: "missing" },
			{ kind: "moved", path: [testUuid("b")] },
			undefined
		]) {
			useDirectoryRoute.mockReturnValue(verdict)
			renderListing({ splat, items })
			pasteFile()

			expect(uploadFileSet).not.toHaveBeenCalled()
			expect(screen.getByTestId("drop-surface").getAttribute("data-disabled")).toBe("true")

			cleanup()
		}

		useDirectoryRoute.mockReturnValue(null)
		renderListing({ splat, items })
		pasteFile()

		expect(uploadFileSet).toHaveBeenCalledExactlyOnceWith([expect.any(globalThis.File)], expect.anything(), testUuid("b"))
		expect(screen.getByTestId("drop-surface").getAttribute("data-disabled")).toBe("false")
	})

	it("selects none of the cached rows it does not show, and drops what was selected before", () => {
		const documents = narrowItem(mockDir("Documents"))
		const press = (id: string) => {
			const handler = useAction.mock.calls.findLast(call => call[0] === id)?.[1] as
				| ((event: { preventDefault: () => void }) => void)
				| undefined

			act(() => {
				handler?.({ preventDefault: vi.fn() })
			})
		}
		const cases: [DriveVariant, unknown][] = [
			["drive", { kind: "trashed", dir: mockDir("a") }],
			["drive", undefined],
			["sharedOut", { kind: "unshared" }]
		]

		for (const [variant, verdict] of cases) {
			useDirectoryRoute.mockReturnValue(null)

			const { select, refresh } = renderListing({ variant, splat, items: [documents] })

			select([documents])
			expect(screen.getByTestId("bulk-bar").textContent).toBe("Documents")

			useDirectoryRoute.mockReturnValue(verdict)
			refresh()

			expect(useDriveStore.getState().selectedItems).toEqual([])

			for (const id of ["drive.selectAll", "drive.invertSelection"]) {
				press(id)

				expect(useDriveStore.getState().selectedItems).toEqual([])
				expect(screen.queryByTestId("bulk-bar")).toBeNull()
			}

			press("drive.trash")
			expect(handleDialogAction).not.toHaveBeenCalled()

			cleanup()
		}
	})

	// Search results show in place of the page's own state.
	it("keeps search hits selectable there, and drops them once the search ends", () => {
		const hit = narrowItem(mockDir("Hit"))

		useDirectoryRoute.mockReturnValue({ kind: "trashed", dir: mockDir("a") })
		searchState.current = { ...searchState.current, active: true, results: [hit], total: 1n, status: "settled" }

		const { select, refresh } = renderListing({ splat, items: [narrowItem(mockDir("Documents"))] })

		select([hit])

		expect(renderedNames()).toEqual(["Hit"])
		expect(screen.getByTestId("bulk-bar").textContent).toBe("Hit")

		searchState.current = { ...searchState.current, active: false, results: [], total: 0n, status: "idle" }
		refresh()

		expect(useDriveStore.getState().selectedItems).toEqual([])
		expect(screen.queryByTestId("bulk-bar")).toBeNull()
	})

	it("asks the server again once it refused the listing as not found, even under rows still on screen", () => {
		listingQuery.current = {
			data: [narrowItem(mockDir("Documents"))],
			status: "error",
			isRefetchError: true,
			error: Object.assign(new Error("Directory not found."), { name: "FolderNotFound" })
		}
		renderListing({ splat })

		expect(useDirectoryRoute).toHaveBeenLastCalledWith("drive", [testUuid("a"), testUuid("b")], true)
	})

	it("takes the corrected chain when a link of the route broke", () => {
		useDirectoryRoute.mockReturnValue({ kind: "moved", path: [testUuid("x"), testUuid("b")] })
		renderListing({ splat })

		expect(navigate).toHaveBeenCalledWith({ to: "/drive/$", params: { _splat: `${testUuid("x")}/${testUuid("b")}` }, replace: true })
	})
})

describe("DirectoryListing — gone directories (shared)", () => {
	const splat = `${testUuid("a")}/${testUuid("b")}`
	const gone = (kind: string) => ({
		data: undefined,
		status: "error" as const,
		isRefetchError: false,
		error: Object.assign(new Error("not found"), { name: kind })
	})

	it("says a Shared with me directory its listing no longer reaches is unavailable", () => {
		for (const kind of ["FolderNotFound", "SharedDirectoryNotFound"]) {
			listingQuery.current = gone(kind)
			renderListing({ variant: "sharedIn", splat })

			expect(screen.getByTestId("route-gone").getAttribute("data-kind")).toBe("unavailable")
			cleanup()
		}
	})

	it("keeps the plain error for a Shared with me listing that failed for another reason", () => {
		listingQuery.current = { data: undefined, status: "error", isRefetchError: false, error: new Error("network down") }
		renderListing({ variant: "sharedIn", splat })

		expect(screen.queryByTestId("route-gone")).toBeNull()
	})

	it("asks a gone Shared with others directory's own state, and says when it is no longer shared", () => {
		listingQuery.current = gone("SharedDirectoryNotFound")
		useDirectoryRoute.mockReturnValue({ kind: "unshared" })
		renderListing({ variant: "sharedOut", splat })

		expect(useDirectoryRoute).toHaveBeenLastCalledWith("sharedOut", [testUuid("a"), testUuid("b")], true)
		expect(screen.getByTestId("route-gone").getAttribute("data-kind")).toBe("unshared")
	})
})

describe("DirectoryListing — write gate", () => {
	it("enables every write surface in an online, loaded drive listing", () => {
		renderListing({ items: [narrowItem(mockDir("Documents"))] })

		expect(writeSurfaceStates()).toEqual({ newMenu: "false", dropzone: "false", backgroundMenu: "false" })
	})

	it("disables them while offline — every one of them writes through the SDK", () => {
		useIsOnline.mockReturnValue(false)
		renderListing({ items: [narrowItem(mockDir("Documents"))] })

		expect(writeSurfaceStates()).toEqual({ newMenu: "true", dropzone: "true", backgroundMenu: "true" })
	})

	it("disables them while the listing is still loading — there is no confirmed target uuid yet", () => {
		listingQuery.current = { data: undefined, status: "pending", isRefetchError: false, error: null }
		renderListing()

		expect(writeSurfaceStates()).toEqual({ newMenu: "true", dropzone: "true", backgroundMenu: "absent" })
	})

	// A failed background refetch keeps its rows (status "error" with data), and the listing keeps
	// rendering them — so it must keep offering what those rows offer.
	it("keeps them enabled, and the bulk bar up, when a background refetch fails over rows still on screen", () => {
		const documents = narrowItem(mockDir("Documents"))

		listingQuery.current = { data: [documents], status: "error", isRefetchError: true, error: new Error("refetch failed") }

		const { select } = renderListing()

		select([documents])

		expect(renderedNames()).toEqual(["Documents"])
		expect(writeSurfaceStates()).toEqual({ newMenu: "false", dropzone: "false", backgroundMenu: "false" })
		expect(screen.getByTestId("bulk-bar").textContent).toBe("Documents")
	})

	it("disables them on the sharedOut ROOT but enables them inside an owned nested sharedOut directory", () => {
		renderListing({ variant: "sharedOut", splat: "" })

		expect(writeSurfaceStates()).toEqual({ newMenu: "true", dropzone: "true", backgroundMenu: "true" })

		cleanup()
		renderListing({ variant: "sharedOut", splat: testUuid("nested") })

		expect(writeSurfaceStates()).toEqual({ newMenu: "false", dropzone: "false", backgroundMenu: "false" })
	})

	it("disables them on every variant that has no directory to write into", () => {
		for (const variant of ["trash", "favorites", "recents", "links", "sharedIn"] as const) {
			renderListing({ variant })

			expect(writeSurfaceStates()).toEqual({ newMenu: "true", dropzone: "true", backgroundMenu: "true" })

			cleanup()
		}
	})

	it("keeps a preview's moved files exactly where the listing keeps their rows", () => {
		const cases: [DriveVariant, string, boolean][] = [
			["recents", "", true],
			["favorites", "", true],
			["links", "", true],
			["sharedOut", "", true],
			["sharedOut", testUuid("nested"), false],
			["drive", "", false],
			["trash", "", false]
		]

		for (const [variant, splat, keepsMoved] of cases) {
			renderListing({ variant, splat })

			expect(dialogHostParams).toHaveBeenLastCalledWith(expect.objectContaining({ variant, keepsMoved }))

			cleanup()
		}

		searchState.current = { ...searchState.current, active: true }
		renderListing()

		expect(dialogHostParams).toHaveBeenLastCalledWith(expect.objectContaining({ variant: "drive", keepsMoved: true }))
	})

	it("wraps the empty-directory placeholder too, under the same gate", () => {
		renderListing()

		expect(writeSurfaceStates()).toEqual({ newMenu: "false", dropzone: "false", backgroundMenu: "false" })
	})

	// Both copies registering the shortcut would open two dialogs on one keypress.
	it("leaves the New directory shortcut to the toolbar when the empty state offers the menu too", () => {
		renderListing()

		const action = EmptyState.mock.lastCall?.[0].action
		const emptyStateCopy = isValidElement<{ shortcut?: boolean }>(action) && action.type === NewMenu ? action : undefined

		expect(emptyStateCopy?.props.shortcut).toBe(false)
		expect(screen.getByTestId("new-menu").getAttribute("data-shortcut")).toBe("true")
	})

	it("drops the selection when the empty-space menu opens, as a click-away does", () => {
		const documents = narrowItem(mockDir("Documents"))
		const { select } = renderListing({ items: [documents] })

		select([documents])
		act(() => {
			screen.getByTestId("background-menu-open").click()
		})

		expect(useDriveStore.getState().selectedItems).toEqual([])
	})
})

// The live free-tier e2e account has no blocked users, so this wiring is unreachable in a browser.
describe("DirectoryListing — blocked-sharer filter (sharedIn only)", () => {
	const items = [narrowItem(mockSharedRootDir("FromBlocked", BLOCKED_ROLE)), narrowItem(mockSharedFile("FromFriend", OK_ROLE))]

	it("hides a blocked sharer's item from sharedIn", () => {
		useBlockedUsers.mockReturnValue(blockedUsers)
		renderListing({ variant: "sharedIn", items })

		expect(renderedNames()).toEqual(["FromFriend"])
	})

	it("leaves every other variant's listing untouched by the same blocked set", () => {
		useBlockedUsers.mockReturnValue(blockedUsers)
		renderListing({ variant: "sharedOut", items })

		expect(renderedNames()).toEqual(["FromBlocked", "FromFriend"])
	})

	// The underlying contacts read is gated on this flag, and a disabled query derives to an EMPTY
	// blocked set — so an accidental `false` here silently unblocks every blocked sharer.
	it("fetches the blocked list for sharedIn and for nothing else", () => {
		renderListing({ variant: "sharedIn" })

		expect(useBlockedUsers).toHaveBeenCalledWith(true)

		cleanup()
		vi.clearAllMocks()
		useBlockedUsers.mockReturnValue(EMPTY_BLOCKED_USERS)

		for (const variant of ["drive", "trash", "favorites", "recents", "links", "sharedOut"] as const) {
			renderListing({ variant })
			cleanup()
		}

		expect(useBlockedUsers.mock.calls.every(call => call[0] === false)).toBe(true)
	})

	// Blocking a contact while their shared item sits in the selection: the bulk bar must not keep a row
	// nobody can see any more in its scope.
	it("purges a selected item whose sharer just became blocked", () => {
		const { select, refresh } = renderListing({ variant: "sharedIn", items })

		select(items)
		useBlockedUsers.mockReturnValue(blockedUsers)
		refresh()

		expect(useDriveStore.getState().selectedItems.map(item => item.data.uuid)).toEqual([items[1]?.data.uuid])
	})
})

// The preference is stored as HIDE and applies only to the two surfaces you browse your own content on.
describe("DirectoryListing — hidden-items filter", () => {
	const items = [narrowItem(mockDir("Documents")), narrowItem(mockFile(".env"))]

	it("applies the hide preference on the drive listing", () => {
		hiddenPref.current = true
		renderListing({ variant: "drive", items })

		expect(renderedNames()).toEqual(["Documents"])
	})

	it("never applies it to a variant it does not own, however the preference is set", () => {
		hiddenPref.current = true
		renderListing({ variant: "trash", items })

		expect(renderedNames()).toEqual(["Documents", ".env"])
	})

	it("purges a selected row the hide filter removed from view", () => {
		const { select, refresh } = renderListing({ variant: "drive", items })

		select(items)
		hiddenPref.current = true
		refresh()

		expect(useDriveStore.getState().selectedItems.map(item => item.data.decryptedMeta?.name)).toEqual(["Documents"])
	})
})

// Writes and socket events replace a row in its listing, never in the selection: a paste, a copy or a
// move of the click-time snapshot would carry the name it had then.
describe("DirectoryListing — selection reconcile", () => {
	it("hands the bulk bar a selected row as its listing now holds it", () => {
		for (const variant of ["drive", "recents"] as const) {
			const selected = narrowItem(mockFile("Old name", testUuid("row")))
			const { select, refresh } = renderListing({ variant, items: [selected, narrowItem(mockDir("Documents"))] })

			select([selected])
			listingQuery.current = {
				...listingQuery.current,
				data: [narrowItem(mockFile("New name", testUuid("row"))), narrowItem(mockDir("Documents"))]
			}
			refresh()

			expect(screen.getByTestId("bulk-bar").textContent).toBe("New name")

			cleanup()
		}
	})

	// Restored, moved, archived or emptied elsewhere, or dropped by a refetch: "Delete permanently" acts by uuid
	// wherever the item now is.
	it("drops a selected item its listing no longer holds, keeping the rest", () => {
		for (const variant of ["trash", "drive", "recents"] as const) {
			const left = narrowItem(mockFile("left.pdf"))
			const stays = narrowItem(mockFile("stays.pdf"))
			const { select, refresh } = renderListing({ variant, items: [left, stays] })

			select([left, stays])
			listingQuery.current = { ...listingQuery.current, data: [stays] }
			refresh()

			expect(useDriveStore.getState().selectedItems).toEqual([stays])

			listingQuery.current = { ...listingQuery.current, data: [] }
			refresh()

			expect(useDriveStore.getState().selectedItems).toEqual([])

			cleanup()
		}
	})

	it("keeps a selected item the local filter hides, and the whole selection while no rows are loaded", () => {
		const selected = [narrowItem(mockFile("report.pdf")), narrowItem(mockFile("notes.pdf"))]
		const { select, refresh } = renderListing({ variant: "trash", items: selected })

		select(selected)
		fireEvent.change(screen.getByTestId("search-input"), { target: { value: "report" } })
		listingQuery.current = { ...listingQuery.current, data: [...selected] }
		refresh()

		expect(renderedNames()).toEqual(["report.pdf"])
		expect(useDriveStore.getState().selectedItems).toEqual(selected)

		listingQuery.current = { ...listingQuery.current, data: undefined, status: "pending" }
		refresh()

		expect(useDriveStore.getState().selectedItems).toEqual(selected)
	})

	it("drops only the Shared by me row whose receiver lost the item", () => {
		const row = (id: number, email: string) => narrowItem(mockSharedFile("Report", receiverRole(id, email)))
		const bob = row(1, "bob@x.com")
		const carol = row(2, "carol@x.com")
		const { select, refresh } = renderListing({ variant: "sharedOut", items: [bob, carol] })

		select([bob, carol])
		listingQuery.current = { ...listingQuery.current, data: [bob] }
		refresh()

		expect(useDriveStore.getState().selectedItems).toEqual([bob])
	})

	// The Shared by me root lists an item once per receiver, and each row unshares only its own receiver.
	it("hands the bulk bar the Shared by me root row that was selected, not another receiver's", () => {
		const row = (id: number, email: string) => narrowItem(mockSharedFile("Report", receiverRole(id, email)))
		const carol = row(2, "carol@x.com")
		const { select } = renderListing({ variant: "sharedOut", items: [row(1, "bob@x.com"), carol] })

		select([carol])

		expect(screen.getByTestId("bulk-bar").getAttribute("data-receivers")).toBe("carol@x.com")
	})
})

// Search results are PUSH-fed: a live resync can drop a selected hit with no navigation involved, and
// the freshest copy of a still-selected hit lives in the result set, not in the click-time snapshot.
describe("DirectoryListing — search-driven selection reconcile", () => {
	const stale = narrowItem(mockDir("Old name", testUuid("hit")))
	const fresh = narrowItem(mockDir("New name", testUuid("hit")))
	const dropped = narrowItem(mockDir("Dropped"))

	function activateSearch(results: DriveItem[]): void {
		searchState.current = {
			...searchState.current,
			input: "n",
			active: true,
			results,
			total: BigInt(results.length),
			status: "settled"
		}
	}

	it("hands the bulk bar the freshest copy of a still-selected hit, not the click-time snapshot", () => {
		activateSearch([fresh])

		const { select } = renderListing({ variant: "drive" })

		select([stale])

		expect(screen.getByTestId("bulk-bar").textContent).toBe("New name")
	})

	// Hits span the whole subtree: warming each one's size would be a recursive server-side walk per hit.
	it("shows search hits' cached sizes without warming new ones", () => {
		renderListing({ variant: "drive", items: [narrowItem(mockDir("Documents"))] })

		expect(useDriveDirectorySizes).toHaveBeenLastCalledWith(expect.objectContaining({ prefetch: true }))

		cleanup()
		activateSearch([fresh])
		renderListing({ variant: "drive" })

		expect(useDriveDirectorySizes).toHaveBeenLastCalledWith(expect.objectContaining({ items: [fresh], prefetch: false }))
	})

	it("keeps a selected hit from below the directory while its listing changes", () => {
		activateSearch([fresh])

		const { select, refresh } = renderListing({ variant: "drive", items: [dropped] })

		select([fresh])
		listingQuery.current = { ...listingQuery.current, data: [] }
		refresh()

		expect(useDriveStore.getState().selectedItems).toEqual([fresh])
	})

	it("drops a selected hit that a push removed from the result set", () => {
		activateSearch([fresh, dropped])

		const { select, refresh } = renderListing({ variant: "drive" })

		select([fresh, dropped])
		activateSearch([fresh])
		refresh()

		expect(useDriveStore.getState().selectedItems.map(item => item.data.uuid)).toEqual([fresh.data.uuid])
	})
})

// Shared by me lists an item once per receiver: each row is its own row, never a copy of another's state.
describe("DirectoryListing — per-receiver rows on the Shared by me root", () => {
	it("highlights only the receiver row that was selected", () => {
		const row = (id: number, email: string) => narrowItem(mockSharedFile("Report", receiverRole(id, email)))
		const carol = row(2, "carol@x.com")
		const { select } = renderListing({ variant: "sharedOut", items: [row(1, "bob@x.com"), carol] })

		select([carol])

		const selectedReceivers = screen
			.getAllByTestId("row")
			.filter(element => element.getAttribute("data-selected") === "true")
			.map(element => element.getAttribute("data-receiver"))

		expect(selectedReceivers).toEqual(["carol@x.com"])
	})
})

// The listing re-renders on every scroll frame, cursor move and marquee frame; none of those may rebuild
// (and so re-sort) the rows every consumer reads.
// Every other Trash entry point withholds Trash where the bulk bar does.
describe("DirectoryListing — Delete/Backspace trash shortcut", () => {
	function pressTrash(): void {
		const registration = useAction.mock.calls.findLast(call => call[0] === "drive.trash")
		const handler = registration?.[1] as ((event: { preventDefault: () => void }) => void) | undefined

		act(() => {
			handler?.({ preventDefault: vi.fn() })
		})
	}

	it("opens the trash confirm for owned items", () => {
		const documents = narrowItem(mockDir("Documents"))
		const { select } = renderListing({ variant: "drive", items: [documents] })

		select([documents])
		pressTrash()

		expect(handleDialogAction).toHaveBeenCalledWith("trash", [documents])
	})

	// What takes a share out of Shared with me is leaving it, never trashing someone else's item.
	it("stops the share for a shared root in Shared with me", () => {
		const shared = narrowItem(mockSharedFile("FromFriend", OK_ROLE))
		const { select } = renderListing({ variant: "sharedIn", items: [shared] })

		select([shared])
		pressTrash()

		expect(handleDialogAction).toHaveBeenCalledExactlyOnceWith("unshare", [shared])
	})

	it("does nothing in the trash, where deleting forever has its own key", () => {
		const trashed = narrowItem(mockFile("old.pdf"))
		const { select } = renderListing({ variant: "trash", items: [trashed] })

		select([trashed])
		pressTrash()

		expect(handleDialogAction).not.toHaveBeenCalled()
	})
})

// The list keys act on the selection where, and only where, the bulk bar offers the same action.
describe("DirectoryListing — selection keys", () => {
	function press(id: string): void {
		const registration = useAction.mock.calls.findLast(call => call[0] === id)
		const handler = registration?.[1] as ((event: { preventDefault: () => void }) => void) | undefined

		act(() => {
			handler?.({ preventDefault: vi.fn() })
		})
	}

	it("restores and deletes forever a selection in the trash, each through its confirm", () => {
		const trashed = [narrowItem(mockFile("old.pdf")), narrowItem(mockFile("older.pdf"))]
		const { select } = renderListing({ variant: "trash", items: trashed })

		select(trashed)
		press("drive.restore")
		press("drive.deletePermanently")

		expect(handleDialogAction.mock.calls).toEqual([
			["restoreSelected", trashed],
			["delete", trashed]
		])
	})

	it("neither restores nor deletes forever outside the trash", () => {
		const documents = narrowItem(mockDir("Documents"))
		const { select } = renderListing({ variant: "drive", items: [documents] })

		select([documents])
		press("drive.restore")
		press("drive.deletePermanently")

		expect(handleDialogAction).not.toHaveBeenCalled()
	})

	it("copies anywhere the selection can be read, and shares only what is the caller's", () => {
		const shared = narrowItem(mockSharedFile("FromFriend", OK_ROLE))
		const sharedIn = renderListing({ variant: "sharedIn", items: [shared] })

		sharedIn.select([shared])
		press("drive.copyTo")
		press("drive.share")

		expect(handleDialogAction.mock.calls).toEqual([["copy", [shared]]])

		cleanup()
		handleDialogAction.mockClear()

		const documents = narrowItem(mockDir("Documents"))
		const drive = renderListing({ variant: "drive", items: [documents] })

		drive.select([documents])
		press("drive.copyTo")
		press("drive.share")

		expect(handleDialogAction.mock.calls).toEqual([
			["copy", [documents]],
			["share", [documents]]
		])
	})

	it("moves owned items, and never someone else's", () => {
		const documents = narrowItem(mockDir("Documents"))
		const { select } = renderListing({ variant: "drive", items: [documents] })

		select([documents])
		press("drive.move")

		expect(handleDialogAction).toHaveBeenCalledExactlyOnceWith("move", [documents])

		cleanup()
		handleDialogAction.mockClear()

		const shared = narrowItem(mockSharedFile("FromFriend", OK_ROLE))
		const sharedIn = renderListing({ variant: "sharedIn", items: [shared] })

		sharedIn.select([shared])
		press("drive.move")

		expect(handleDialogAction).not.toHaveBeenCalled()
	})
})

// Empty trash empties the whole trash, whatever the local filter shows.
describe("DirectoryListing — Empty trash trigger", () => {
	it("stays while a filter matches nothing in a non-empty trash", () => {
		renderListing({ variant: "trash", items: [narrowItem(mockFile("report.pdf"))] })

		fireEvent.change(screen.getByTestId("search-input"), { target: { value: "no such name" } })

		expect(renderedNames()).toEqual([])
		expect(screen.queryByTestId("empty-trash")).not.toBeNull()
	})

	it("is absent from an empty trash", () => {
		renderListing({ variant: "trash", items: [] })

		expect(screen.queryByTestId("empty-trash")).toBeNull()
	})
})

// Pending upload rows sit above the listbox, not in it: nothing that indexes, selects or counts items may
// see them, and a progress tick must not reach the listing.
describe("DirectoryListing — pending uploads", () => {
	function startUpload(parentUuid: string | null, id = "upload"): void {
		const batch = { id: `run-${id}`, parentUuid }
		act(() => {
			useTransfersStore.getState().startUploadBatch(batch)
			useTransfersStore.getState().add(makeTransfer({ id, name: `${id}.txt`, size: 1_000, batch }))
		})
	}

	function pendingList(): HTMLElement | null {
		return screen.queryByRole("list", { name: "Transfers into this directory" })
	}

	beforeEach(() => {
		useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {}, uploadBatches: {}, batchSpeedSamples: {} })
	})

	it("renders an upload into the directory on screen as the listbox's first row, before its items, with a progress bar", () => {
		startUpload(null)
		renderListing({ items: [narrowItem(mockDir("Documents"))] })

		const pending = pendingList()
		const listbox = screen.getByRole("listbox")
		const [firstRow] = within(listbox).getAllByTestId("row")

		expect(pending).not.toBeNull()
		expect(listbox.contains(pending)).toBe(true)
		expect(firstRow === undefined ? 0 : pending?.compareDocumentPosition(firstRow)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

		const row = within(pending ?? document.body).getByRole("listitem", { name: "upload.txt" })

		expect(within(row).queryAllByRole("option")).toEqual([])
		expect(within(row).getByRole("progressbar", { name: "upload.txt" }).getAttribute("aria-valuenow")).toBe("0")
		expect(renderedNames()).toEqual(["Documents"])
	})

	it("keeps the pending row out of the items the virtualizer, the keyboard nav and select-all read", () => {
		const documents = narrowItem(mockDir("Documents"))

		startUpload(null)
		renderListing({ items: [documents] })

		expect(virtualizerItems.at(-1)).toEqual([documents])

		const registration = useAction.mock.calls.findLast(call => call[0] === "drive.selectAll")
		const selectAll = registration?.[1] as ((event: { preventDefault: () => void }) => void) | undefined

		act(() => {
			selectAll?.({ preventDefault: vi.fn() })
		})

		expect(useDriveStore.getState().selectedItems).toEqual([documents])
	})

	it("shows the pending row instead of the empty state in an otherwise empty directory", () => {
		startUpload(null)
		renderListing({ items: [] })

		expect(pendingList()).not.toBeNull()
		expect(EmptyState).not.toHaveBeenCalled()
		expect(screen.getByRole("listbox")).not.toBeNull()
	})

	it("does not re-render the listing on a progress tick; only the row moves", () => {
		startUpload(null)
		renderListing({ items: [narrowItem(mockDir("Documents"))] })

		const renders = virtualizerItems.length

		act(() => {
			useTransfersStore.getState().setProgress("upload", 500)
		})

		expect(virtualizerItems.length).toBe(renders)
		expect(screen.getByRole("progressbar", { name: "upload.txt" }).getAttribute("aria-valuenow")).toBe("50")
	})

	it("drops the row, and brings the empty state back, once the upload finishes", () => {
		startUpload(null)
		renderListing({ items: [] })

		act(() => {
			useTransfersStore.getState().settle("upload", "done")
			useTransfersStore.getState().endUploadBatch("run-upload")
		})

		expect(pendingList()).toBeNull()
		expect(EmptyState).toHaveBeenCalled()
	})

	it("shows nothing for an upload into another directory", () => {
		startUpload(testUuid("elsewhere"))
		renderListing({ items: [] })

		expect(pendingList()).toBeNull()
		expect(EmptyState).toHaveBeenCalled()
	})

	it("shows nothing where no upload can land, nor over search results", () => {
		startUpload(null)

		for (const variant of ["trash", "recents", "favorites", "sharedIn", "links"] as const) {
			renderListing({ variant, items: [narrowItem(mockFile("report.pdf"))] })

			expect(pendingList()).toBeNull()

			cleanup()
		}

		searchState.current = { ...searchState.current, input: "r", active: true, results: [], total: 0n, status: "settled" }
		renderListing({ variant: "drive", items: [narrowItem(mockFile("report.pdf"))] })

		expect(pendingList()).toBeNull()
	})
})
