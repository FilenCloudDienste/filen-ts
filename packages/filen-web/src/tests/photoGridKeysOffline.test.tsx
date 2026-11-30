// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement, type ReactNode } from "react"
import { act, cleanup, render } from "@testing-library/react"
import { QueryClient, onlineManager } from "@tanstack/react-query"
import type { File, UuidStr } from "@filen/sdk-rs"

// The grid's network keys are off offline, so the palette offers none of them, and on again once online.

interface NamedItem {
	data: { decryptedMeta?: { name?: string } | null }
}

const { dialogHostSelection } = vi.hoisted(() => ({ dialogHostSelection: { current: [] as NamedItem[] } }))

function names(items: readonly NamedItem[]): string {
	return items.map(item => item.data.decryptedMeta?.name ?? "").join("|")
}

// The bulk bar portals into the shell's bar slot, which this file renders no shell for.
vi.mock("@/features/shell/lib/windowBarSlot", () => ({ useWindowBarSlot: () => document.body }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/features/photos/queries/preferences", () => ({ usePhotosGridDensityQuery: () => ({ data: undefined, refetch: vi.fn() }) }))
vi.mock("@/features/drive/hooks/useMarqueeSelection", () => ({
	useMarqueeSelection: () => ({ rectStore: { get: () => null, subscribe: () => () => undefined }, onPointerDown: vi.fn() })
}))
vi.mock("@/features/photos/components/photoTile", () => ({ PhotoTile: () => null }))
vi.mock("@/features/drive/components/searchInput", () => ({ SearchInput: () => null }))
vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: (props: { children: ReactNode }) => props.children,
	TooltipTrigger: (props: { render: ReactNode }) => props.render,
	TooltipContent: () => null
}))
vi.mock("@/features/photos/hooks/usePhotosDialogHost", () => ({
	usePhotosDialogHost: (params: { selectedItems: NamedItem[] }) => {
		dialogHostSelection.current = params.selectedItems

		return {
			isDialogOpen: false,
			handleItemAction: vi.fn(),
			handleBulkDialogAction: vi.fn(),
			openPreview: vi.fn(),
			renderActiveDialog: () => null
		}
	}
}))
vi.mock("@/features/photos/components/bulkActionBar", () => ({
	PhotosBulkActionBar: (props: { selectedItems: NamedItem[] }) =>
		createElement("div", { "data-testid": "bulk-bar" }, names(props.selectedItems))
}))

const { setThumbnailVisibleSlots } = vi.hoisted(() => ({ setThumbnailVisibleSlots: vi.fn<(visibleSlots: number) => void>() }))

vi.mock("@/features/drive/lib/thumbnails", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/thumbnails")>()),
	setThumbnailVisibleSlots
}))

import "@/lib/i18n"
import { narrowItem } from "@/features/drive/lib/item"
import { type PhotoItem } from "@/features/photos/lib/captureSort"
import { usePhotosStore } from "@/features/photos/store/usePhotosStore"
import { registerAllActions } from "@/lib/keymap/actions"
import { liveActionIds } from "@/lib/keymap/liveActions"
import { PhotoGrid } from "@/features/photos/components/photoGrid"

registerAllActions()

const ROOT = "root-0000-0000-0000-000000000000"

function photo(label: string, name: string): PhotoItem {
	const item = narrowItem({
		uuid: `${label}-0000-0000-0000-000000000000` as UuidStr,
		stableUUID: undefined,
		parent: ROOT as UuidStr,
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: { type: "decoded", data: { name, mime: "image/jpeg", modified: 1n, size: 1n, key: "k", version: 2 } }
	} satisfies File)

	if (item.type !== "file") {
		throw new Error("a photo narrowed to a non-file arm")
	}

	return item
}

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
	usePhotosStore.setState({ selectedItems: [] })
})

describe("PhotoGrid keys offline", () => {
	it("photos.trash, toggleFavorite, share and rename are not offered while offline, and are again once online", () => {
		const keys = ["photos.trash", "photos.toggleFavorite", "photos.share", "photos.rename"]

		render(createElement(PhotoGrid, { rootUuids: [ROOT], listing: { photos: [photo("p1", "a.jpg")], folders: {} } }))

		for (const id of keys) {
			expect(liveActionIds(null)).toContain(id)
		}

		act(() => {
			onlineManager.setOnline(false)
		})

		for (const id of keys) {
			expect(liveActionIds(null)).not.toContain(id)
		}

		expect(liveActionIds(null)).toContain("photos.info")

		act(() => {
			onlineManager.setOnline(true)
		})

		for (const id of keys) {
			expect(liveActionIds(null)).toContain(id)
		}
	})
})
