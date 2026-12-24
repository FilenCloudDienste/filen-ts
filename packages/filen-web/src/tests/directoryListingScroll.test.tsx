// @vitest-environment jsdom

// Where the listing is scrolled to as its directory changes in place: a cached one renders into the same scroller.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactElement } from "react"
import { act, cleanup, render, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Dir } from "@filen/sdk-rs"

const { listings, prefs, searchState } = vi.hoisted(() => ({
	// Every directory's cached rows, by uuid ("" for a root).
	listings: new Map<string, unknown[]>(),
	prefs: {} as { sort?: unknown; viewMode?: unknown },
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

vi.mock("@/features/shell/lib/windowBarSlot", () => ({ useWindowBarSlot: () => null }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", async () => {
	const { EMPTY_BLOCKED_USERS } = await vi.importActual<typeof import("@filen/shared")>("@filen/shared")

	return { useBlockedUsers: () => EMPTY_BLOCKED_USERS }
})
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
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
vi.mock("@/features/drive/components/breadcrumb", () => ({ Breadcrumb: () => null }))
vi.mock("@/features/drive/hooks/useDirectoryRoute", () => ({ useDirectoryRoute: () => null, invalidateDirectoryRoutes: vi.fn() }))
vi.mock("@/features/drive/components/sortMenu", () => ({ SortMenu: () => null }))
vi.mock("@/features/drive/components/viewModeToggle", () => ({ ViewModeToggle: () => null }))
vi.mock("@/features/drive/components/searchInput", () => ({ SearchInput: () => null }))
vi.mock("@/features/drive/components/newDirectory", () => ({ NewDirectoryDialog: () => null }))
vi.mock("@/features/drive/components/uploadMenu", () => ({
	NewMenu: () => null,
	UploadContextMenu: (props: { render: ReactElement }) => props.render
}))
vi.mock("@/features/drive/components/pendingUploads", () => ({ PendingUploads: () => null, PendingUploadsBar: () => null }))
vi.mock("@/features/drive/components/driveRow", () => ({
	DriveRow: (props: { index: number }) => <div data-testid="row">{props.index}</div>
}))
vi.mock("@/features/drive/components/driveTile", () => ({ DriveTile: () => null }))
vi.mock("@/features/drive/components/bulkActionBar", () => ({ BulkActionBar: () => null }))
vi.mock("@/queries/driveRoot", async importOriginal => ({
	...(await importOriginal<typeof import("@/queries/driveRoot")>()),
	useDriveRootUuidQuery: () => ({ data: "root-uuid" })
}))
vi.mock("@/features/drive/queries/drive", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/queries/drive")>()),
	useDirectoryListingQuery: (_variant: string, uuid: string | null) => {
		const data = listings.get(uuid ?? "")

		return {
			data,
			status: data === undefined ? "pending" : "success",
			fetchStatus: "idle",
			isRefetchError: false,
			error: null,
			refetch: vi.fn()
		}
	},
	useSortPreferencesQuery: () => ({ data: prefs.sort, refetch: vi.fn() }),
	useViewModePreferencesQuery: () => ({ data: prefs.viewMode, refetch: vi.fn() }),
	useHideHiddenItemsPreferenceQuery: () => ({ data: false, refetch: vi.fn() }),
	useHiddenDotFilenRoot: () => null,
	useDirectoryNamesQuery: () => ({ status: "pending", data: undefined, error: null })
}))

import "@/lib/i18n"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { DEFAULT_SORT_PREFERENCES, DEFAULT_VIEW_MODE_PREFERENCES, type DriveVariant } from "@/features/drive/lib/preferences"
import { ROW_HEIGHT } from "@/features/drive/lib/gridLayout"
import { DirectoryListing } from "@/features/drive/components/directoryListing"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { makeTransfer } from "@/tests/fixtures/transfers"
import { testUuid } from "@/tests/support/uuid"
import { mockViewportHeight } from "@/tests/support/viewport"

const VIEWPORT = 400
const ROW_COUNT = 300
const FIRST = testUuid("first")
const SECOND = testUuid("second")

function rows(directory: string, count = ROW_COUNT): DriveItem[] {
	return Array.from({ length: count }, (_, index) => {
		const name = `${directory} ${String(index).padStart(3, "0")}`
		const dir: Dir = {
			uuid: testUuid(name),
			parent: testUuid(directory),
			color: "default",
			timestamp: 1_700_000_000_000n,
			favorited: false,
			meta: { type: "decoded", data: { name } }
		}

		return narrowItem(dir)
	})
}

function isScroller(element: HTMLElement): boolean {
	return element.hasAttribute("data-filen-drag-scroll")
}

function scroller(): HTMLElement {
	const element = screen.getByRole("listbox").parentElement

	if (element === null) {
		throw new Error("no scroller")
	}

	return element
}

function renderedIndexes(): number[] {
	return screen.getAllByTestId("row").map(row => Number(row.textContent))
}

// The scroll event a browser sends for a changed offset, after the script that changed it.
function deliverScroll(): void {
	act(() => {
		scroller().dispatchEvent(new Event("scroll"))
	})
}

function scrollToRow(index: number): void {
	scroller().scrollTop = index * ROW_HEIGHT
	deliverScroll()
}

function renderListing(variant: DriveVariant, splat: string) {
	mockViewportHeight(isScroller, VIEWPORT)

	const view = render(
		<DirectoryListing
			variant={variant}
			splat={splat}
		/>
	)

	// The engine clamps what it scrolls to by it; 0 in jsdom.
	Object.defineProperty(scroller(), "scrollHeight", { configurable: true, value: ROW_COUNT * ROW_HEIGHT })

	return {
		show: (nextSplat: string) => {
			view.rerender(
				<DirectoryListing
					variant={variant}
					splat={nextSplat}
				/>
			)
		}
	}
}

const scrollBy = vi.fn()

beforeEach(() => {
	// jsdom implements neither.
	Object.assign(Element.prototype, {
		scrollTo(this: Element, options: ScrollToOptions) {
			this.scrollTop = options.top ?? 0
		},
		scrollBy(this: Element, options: ScrollToOptions) {
			scrollBy(options.top)
			this.scrollTop += options.top ?? 0
		}
	})
	listings.clear()
	listings.set(FIRST, rows("first"))
	listings.set(SECOND, rows("second"))
	prefs.sort = undefined
	prefs.viewMode = undefined
	searchState.current = { ...searchState.current, input: "", active: false, results: [], total: 0n, status: "idle" }
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
	useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {}, uploadBatches: {}, batchSpeedSamples: {} })
})

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(Element.prototype, "scrollTo")
	Reflect.deleteProperty(Element.prototype, "scrollBy")
})

function startUpload(parentUuid: string): void {
	const batch = { id: "run", parentUuid }

	act(() => {
		useTransfersStore.getState().startUploadBatch(batch)
		useTransfersStore.getState().add(makeTransfer({ id: "upload", batch }))
	})
}

describe("DirectoryListing — scroll position", () => {
	it.each(["drive", "sharedIn", "sharedOut"] as const)("opens another cached directory at its top (%s)", variant => {
		const view = renderListing(variant, FIRST)
		const element = scroller()

		scrollToRow(200)
		expect(renderedIndexes()).toContain(200)

		view.show(SECOND)
		expect(scroller()).toBe(element)
		expect(element.scrollTop).toBe(0)

		deliverScroll()
		expect(renderedIndexes()[0]).toBe(0)
		expect(renderedIndexes()).not.toContain(200)
	})

	it("opens one with uploads running at its top too, and anchors rows only within a directory", () => {
		const view = renderListing("drive", FIRST)

		startUpload(SECOND)
		scrollToRow(200)
		view.show(SECOND)

		expect(scroller().scrollTop).toBe(0)
		expect(scrollBy).not.toHaveBeenCalled()

		scrollToRow(100)
		act(() => {
			useTransfersStore.getState().settle("upload", "done")
			useTransfersStore.getState().endUploadBatch("run")
		})

		expect(scroller().scrollTop).toBe(99 * ROW_HEIGHT)
	})

	it("keeps the position through a refetch, a new order, a view change and a search of the same directory", () => {
		const view = renderListing("drive", FIRST)

		scrollToRow(50)

		const expectKept = () => {
			view.show(FIRST)
			expect(scroller().scrollTop).toBe(50 * ROW_HEIGHT)
		}

		listings.set(FIRST, rows("first"))
		expectKept()

		prefs.sort = { ...DEFAULT_SORT_PREFERENCES, global: "nameDesc" }
		expectKept()

		prefs.viewMode = { ...DEFAULT_VIEW_MODE_PREFERENCES, global: "grid" }
		expectKept()

		prefs.viewMode = undefined
		expectKept()

		const results = rows("first", 200)

		searchState.current = { ...searchState.current, input: "f", active: true, results, total: 200n, status: "settled" }
		expectKept()

		searchState.current = { ...searchState.current, input: "", active: false, results: [], total: 0n, status: "idle" }
		expectKept()
	})

	// The virtualizer still holds the old directory's offset as the reveal runs.
	it.each([3, 205])("scrolls to a revealed row of the directory it opens (row %i)", index => {
		const view = renderListing("drive", FIRST)
		const revealed = listings.get(SECOND)?.[index] as DriveItem

		scrollToRow(200)
		act(() => {
			useDriveStore.getState().requestReveal({ uuid: revealed.data.uuid, variant: "drive", splat: SECOND })
		})
		view.show(SECOND)

		const { scrollTop } = scroller()

		expect(scrollTop).toBeGreaterThan(0)
		expect(scrollTop).toBeLessThanOrEqual(index * ROW_HEIGHT)
		expect(scrollTop + VIEWPORT).toBeGreaterThanOrEqual((index + 1) * ROW_HEIGHT)

		deliverScroll()
		expect(renderedIndexes()).toContain(index)
		expect(useDriveStore.getState().selectedItems).toEqual([revealed])
	})
})
