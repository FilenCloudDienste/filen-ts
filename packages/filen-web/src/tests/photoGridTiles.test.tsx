// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type ReactElement, type ReactNode } from "react"
import { act, cleanup, fireEvent, render as renderUnwrapped, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { File } from "@filen/sdk-rs"

// The grid over its real tiles: what a click and a right-click do to the cursor and the selection, and where the grid
// stands after its layout changes. jsdom lays nothing out, so the scroller's size and scrolling are simulated.

const { density, host, runPhotosBulkFavorite } = vi.hoisted(() => ({
	density: { current: 1 },
	host: { handleItemAction: vi.fn(), handleBulkDialogAction: vi.fn(), openPreview: vi.fn() },
	runPhotosBulkFavorite: vi.fn(() => Promise.resolve())
}))

vi.mock("@/features/shell/lib/windowBarSlot", () => ({ useWindowBarSlot: () => null }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(() => () => undefined), OUTSIDE_OVERLAYS: {} }))
vi.mock("@/lib/keymap/kbd", () => ({ Kbd: () => null }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/photos/queries/preferences", () => ({ usePhotosGridDensityQuery: () => ({ data: density.current }) }))
vi.mock("@/features/drive/hooks/useThumbnail", () => ({ useThumbnail: () => null }))
vi.mock("@/features/drive/components/searchInput", () => ({ SearchInput: () => null }))
vi.mock("@/features/photos/lib/bulkFavorite", () => ({ runPhotosBulkFavorite }))
vi.mock("@/features/photos/hooks/usePhotosDialogHost", () => ({
	usePhotosDialogHost: () => ({ isDialogOpen: false, ...host, renderActiveDialog: () => null })
}))

import "@/lib/i18n"
import { narrowItem } from "@/features/drive/lib/item"
import { type PhotoItem } from "@/features/photos/lib/captureSort"
import { usePhotosStore } from "@/features/photos/store/usePhotosStore"
import { PhotoGrid } from "@/features/photos/components/photoGrid"
import { mockViewportHeight } from "@/tests/support/viewport"
import { testUuid } from "@/tests/support/uuid"

const VIEWPORT_HEIGHT = 600

function photo(name: string): PhotoItem {
	const item = narrowItem({
		uuid: testUuid(name),
		stableUUID: undefined,
		parent: testUuid("root"),
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: { type: "decoded", data: { name, mime: "image/jpeg", modified: 1n, size: 1n, key: "k", version: 2 } }
	} satisfies File)

	if (item.type !== "file") {
		throw new Error("a photo narrowed to a non-file arm")
	}

	return item
}

function photos(count: number): PhotoItem[] {
	return Array.from({ length: count }, (_, index) => photo(`p${String(index)}.jpg`))
}

let resizeTo: (width: number) => void = () => undefined

function gridOf(items: PhotoItem[]): ReactElement {
	return createElement(PhotoGrid, { rootUuids: [testUuid("root")], listing: { photos: items, folders: {} } })
}

function renderGrid(items: PhotoItem[], width: number) {
	const client = new QueryClient()
	const view = renderUnwrapped(gridOf(items), {
		wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
	})

	act(() => {
		resizeTo(width)
	})

	return {
		rerender: (next: PhotoItem[]) => {
			view.rerender(gridOf(next))
		}
	}
}

function tile(name: string): HTMLElement {
	return screen.getByTitle(name)
}

function selectedNames(): string[] {
	return usePhotosStore.getState().selectedItems.map(item => item.data.decryptedMeta?.name ?? "")
}

function select(...items: PhotoItem[]): void {
	act(() => {
		usePhotosStore.setState({ selectedItems: items })
	})
}

function menuEntry(name: string): HTMLElement {
	return screen.getByRole("menuitem", { name })
}

beforeEach(() => {
	density.current = 1
	mockViewportHeight(element => element.getAttribute("role") === "listbox", VIEWPORT_HEIGHT)
	vi.stubGlobal(
		"ResizeObserver",
		class {
			readonly callback: (entries: unknown[], observer: unknown) => void

			constructor(callback: (entries: unknown[], observer: unknown) => void) {
				this.callback = callback
			}

			observe(element: Element): void {
				if (element.getAttribute("role") !== "listbox") {
					return
				}

				const previous = resizeTo

				resizeTo = width => {
					previous(width)
					this.callback([{ target: element, contentRect: { width, height: VIEWPORT_HEIGHT } }], this)
				}
			}

			unobserve(): void {
				return
			}

			disconnect(): void {
				return
			}
		}
	)
	// As a browser scrolls: clamped to the content's height, the event following with the next frame.
	Object.defineProperty(HTMLElement.prototype, "scrollTo", {
		configurable: true,
		value(this: HTMLElement, options: ScrollToOptions) {
			const content = Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? "0")

			this.scrollTop = Math.min(Math.max(options.top ?? 0, 0), content - VIEWPORT_HEIGHT)
		}
	})
})

afterEach(() => {
	cleanup()
	resizeTo = () => undefined
	usePhotosStore.setState({ selectedItems: [] })
	Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
	vi.unstubAllGlobals()
	vi.clearAllMocks()
})

describe("PhotoGrid — click", () => {
	it("moves the cursor to the photo it opens", () => {
		renderGrid(photos(6), 1_000)
		expect(tile("p0.jpg").tabIndex).toBe(0)

		fireEvent.click(tile("p3.jpg"), { detail: 1 })

		expect(host.openPreview).toHaveBeenCalledExactlyOnceWith(expect.anything(), 3)
		expect(tile("p3.jpg").tabIndex).toBe(0)
		expect(tile("p0.jpg").tabIndex).toBe(-1)
		expect(selectedNames()).toEqual([])

		// The range anchor moved with it.
		fireEvent.click(tile("p5.jpg"), { detail: 1, shiftKey: true })
		expect(selectedNames()).toEqual(["p3.jpg", "p4.jpg", "p5.jpg"])
	})
})

describe("PhotoGrid — right-click", () => {
	it("acts on the whole selection inside it", () => {
		const items = photos(6)
		const picked = [1, 3].flatMap(index => items[index] ?? [])

		renderGrid(items, 1_000)
		select(...picked)
		fireEvent.contextMenu(tile("p3.jpg"))

		expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull()
		fireEvent.click(menuEntry("Trash"))
		expect(host.handleBulkDialogAction).toHaveBeenCalledExactlyOnceWith("trash", undefined)
		expect(host.handleItemAction).not.toHaveBeenCalled()
		expect(selectedNames()).toEqual(["p1.jpg", "p3.jpg"])

		fireEvent.contextMenu(tile("p1.jpg"))
		fireEvent.click(menuEntry("Favorite"))
		expect(runPhotosBulkFavorite).toHaveBeenCalledExactlyOnceWith([testUuid("root")], picked)
	})

	it("moves a selection to an unselected photo, cursor and anchor included", () => {
		const items = photos(6)

		renderGrid(items, 1_000)
		select(...items.slice(0, 2))
		fireEvent.contextMenu(tile("p4.jpg"))

		expect(selectedNames()).toEqual(["p4.jpg"])
		expect(tile("p4.jpg").tabIndex).toBe(0)
		fireEvent.click(menuEntry("Rename"))
		expect(host.handleItemAction).toHaveBeenCalledExactlyOnceWith("rename", items[4], undefined)
	})

	it("selects nothing when nothing was selected, so the next click still opens", () => {
		renderGrid(photos(6), 1_000)
		fireEvent.contextMenu(tile("p4.jpg"))

		expect(menuEntry("Rename")).toBeTruthy()
		expect(selectedNames()).toEqual([])
	})
})

describe("PhotoGrid — layout change", () => {
	const HEADER = 40
	const GAP = 2

	function scroller(): HTMLElement {
		return screen.getByRole("listbox")
	}

	function scrolled(): void {
		act(() => {
			scroller().dispatchEvent(new Event("scroll"))
		})
	}

	function scrollTo(top: number): void {
		scroller().scrollTop = top
		scrolled()
	}

	// Two columns of 199px cells at 400px, and three of 132px at the smallest density: one month, so tile row n starts
	// under its header.
	function rowTop(row: number, cell: number): number {
		return HEADER + GAP + row * (cell + GAP)
	}

	it("keeps the photo at the top there through a density change and back, however far into its row", () => {
		const items = photos(300)
		const { rerender } = renderGrid(items, 400)
		const start = rowTop(50, 199) + 199 / 2

		scrollTo(start)
		density.current = 0
		rerender([...items])
		// Photo 100 is in the 34th row of three, half of it scrolled past.
		expect(scroller().scrollTop).toBe(rowTop(33, 132) + 132 / 2)

		// Before the browser reports the grid's own scroll, and after it.
		density.current = 1
		rerender([...items])
		expect(scroller().scrollTop).toBe(start)
		scrolled()
		density.current = 0
		rerender([...items])
		scrolled()
		density.current = 1
		rerender([...items])
		expect(scroller().scrollTop).toBe(start)
	})

	it("does not drift through a resize", () => {
		renderGrid(photos(300), 400)
		scrollTo(rowTop(50, 199))

		for (const width of [560, 700, 400]) {
			act(() => {
				resizeTo(width)
			})
			scrolled()
		}

		expect(scroller().scrollTop).toBe(rowTop(50, 199))
	})

	it("follows a scroll in between", () => {
		renderGrid(photos(300), 400)
		scrollTo(rowTop(50, 199))
		act(() => {
			resizeTo(700)
		})
		scrolled()
		scrollTo(rowTop(0, 199))
		act(() => {
			resizeTo(400)
		})

		expect(scroller().scrollTop).toBeLessThan(rowTop(2, 199))
	})

	it("stays at the top, and where it is when only the photos change", () => {
		const items = photos(300)
		const { rerender } = renderGrid(items, 400)

		density.current = 0
		rerender([...items])
		expect(scroller().scrollTop).toBe(0)

		scrollTo(5_000)
		rerender(items.slice(10))
		expect(scroller().scrollTop).toBe(5_000)
	})
})
