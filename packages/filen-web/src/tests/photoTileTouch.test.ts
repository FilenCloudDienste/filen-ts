// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { QueryClient } from "@tanstack/react-query"
import type { File } from "@filen/sdk-rs"
import "@/lib/i18n"

// The tile's menus pull the SDK surface in transitively.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/lib/keymap/kbd", () => ({ Kbd: () => null }))
vi.mock("@/features/drive/hooks/useThumbnail", () => ({ useThumbnail: () => null }))

const { desktop, storedFiles, menuBuilds } = vi.hoisted(() => ({
	desktop: { present: false },
	storedFiles: new Set<string>(),
	menuBuilds: vi.fn<(items: readonly unknown[]) => void>()
}))

vi.mock("@/features/drive/lib/selectionActions", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/drive/lib/selectionActions")>()

	return {
		...actual,
		driveSelectionActions: (...args: Parameters<typeof actual.driveSelectionActions>) => {
			menuBuilds(args[0])

			return actual.driveSelectionActions(...args)
		}
	}
})

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	isDesktopApp: () => desktop.present
}))
vi.mock("@/features/offline/lib/offlineStore", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/offline/lib/offlineStore")>()),
	useOfflineHas: (set: string, uuid: string) => set === "files" && storedFiles.has(uuid)
}))

import { narrowItem } from "@/features/drive/lib/item"
import { type PhotoItem } from "@/features/photos/lib/captureSort"
import { PhotoTile, type PhotoTileProps } from "@/features/photos/components/photoTile"
import { touchLongPress, touchTap } from "@/tests/support/touch"

const INDEX = 7

function photo(favorited = false): PhotoItem {
	const file: File = {
		uuid: "a-0000-0000-0000-000000000000",
		stableUUID: undefined,
		parent: "root-0000-0000-0000-000000000000",
		size: 1n,
		favorited,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: { type: "decoded", data: { name: "a.jpg", mime: "image/jpeg", modified: 0n, size: 1n, key: "k", version: 2 } }
	}
	const item = narrowItem(file)

	if (item.type !== "file") {
		throw new Error("fixture narrowed to a non-file arm")
	}

	return item
}

function renderTile({ item = photo(), bulkMenu }: { item?: PhotoItem; bulkMenu?: PhotoTileProps["bulkMenu"] } = {}) {
	const onTileClick = vi.fn<PhotoTileProps["onTileClick"]>()
	const onTileToggle = vi.fn<PhotoTileProps["onTileToggle"]>()
	const onTileRetarget = vi.fn<PhotoTileProps["onTileRetarget"]>()

	render(
		createElement(PhotoTile, {
			rootUuids: ["root"],
			item,
			index: INDEX,
			total: 9,
			selected: bulkMenu !== undefined,
			active: false,
			registerRef: () => undefined,
			onTileClick,
			onTileToggle,
			onTileRetarget,
			bulkMenu,
			onItemAction: () => undefined
		})
	)

	return { tile: screen.getByRole("option"), onTileClick, onTileToggle, onTileRetarget }
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
	desktop.present = false
	storedFiles.clear()
	menuBuilds.mockClear()
})

describe("PhotoTile — touch", () => {
	it("reports a tap as touch and a mouse click as mouse", () => {
		const { tile, onTileClick } = renderTile()

		touchTap(tile)
		fireEvent.pointerDown(tile, { pointerType: "mouse", pointerId: 2, isPrimary: true, button: 0 })
		fireEvent.click(tile, { detail: 1 })

		expect(onTileClick.mock.calls.map(call => [call[0], call[2]])).toEqual([
			[INDEX, "touch"],
			[INDEX, "mouse"]
		])
	})

	it("toggles on a long-press, with no menu and no click (so no viewer) after it", () => {
		const { tile, onTileClick, onTileToggle, onTileRetarget } = renderTile()

		touchLongPress(tile)

		expect(onTileToggle).toHaveBeenCalledExactlyOnceWith(INDEX)
		expect(onTileRetarget).not.toHaveBeenCalled()
		expect(onTileClick).not.toHaveBeenCalled()
		expect(screen.queryByRole("menu")).toBeNull()
	})
})

describe("PhotoTile — selection check", () => {
	it("is there before the tile is selected, revealed on hover and keyboard focus", () => {
		const { tile } = renderTile()
		const check = tile.querySelector("[data-photo-select-check]")

		expect(check).not.toBeNull()
		expect(check?.className).toContain("opacity-0")
		expect(check?.className).toContain("group-hover/tile:opacity-100")
		expect(check?.className).toContain("group-focus-visible/tile:opacity-100")
	})

	it("toggles the tile on a click, without opening it", () => {
		const { tile, onTileClick, onTileToggle } = renderTile()
		const check = tile.querySelector("[data-photo-select-check]")

		if (check === null) {
			throw new Error("no check")
		}

		fireEvent.click(check, { detail: 1 })

		expect(onTileToggle).toHaveBeenCalledExactlyOnceWith(INDEX)
		expect(onTileClick).not.toHaveBeenCalled()
	})
})

describe("PhotoTile — menus", () => {
	it("goes over the selection only once its menu opens, not in every selected tile", () => {
		const items = [photo(), photo(true)]
		const { tile } = renderTile({ bulkMenu: { items, onDialogAction: () => undefined } })

		expect(menuBuilds).not.toHaveBeenCalled()

		fireEvent.contextMenu(tile)

		expect(screen.getByRole("menuitem", { name: "Trash" })).toBeTruthy()
		expect(menuBuilds).toHaveBeenCalledWith(items)
	})
})

describe("PhotoTile — name and badges", () => {
	// Asserted as text: jsdom's name computation falls back to the title, a browser's does not once there is content.
	it("starts its content with the photo's name, before the badges", () => {
		const { tile } = renderTile({ item: photo(true) })

		expect(tile.textContent).toMatch(/^a\.jpg.*Favorited/)
		expect(tile.getAttribute("title")).toBe("a.jpg")
	})

	it("shows the offline badge beside the star on a stored photo in the desktop app", () => {
		const item = photo(true)
		desktop.present = true
		storedFiles.add(item.data.uuid)

		const { tile } = renderTile({ item })
		const badge = tile.querySelector("[data-offline-badge]")

		expect(badge?.textContent).toBe("Available offline")
		expect(badge?.parentElement?.querySelector("svg.lucide-star")).not.toBeNull()
	})

	it("shows none on a photo not stored, nor in a browser", () => {
		desktop.present = true
		expect(renderTile().tile.querySelector("[data-offline-badge]")).toBeNull()
		cleanup()

		const item = photo()
		desktop.present = false
		storedFiles.add(item.data.uuid)
		expect(renderTile({ item }).tile.querySelector("[data-offline-badge]")).toBeNull()
	})
})
