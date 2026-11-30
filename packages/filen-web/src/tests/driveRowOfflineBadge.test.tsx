// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactElement } from "react"
import type { Dir, File } from "@filen/sdk-rs"
import type { DesktopOfflineItem, DesktopOfflineItemState } from "@filen/shared/desktop"
import "@/lib/i18n"

const { desktop, marks } = vi.hoisted(() => ({
	desktop: { bridge: undefined as object | undefined },
	marks: { files: new Set<string>(), directories: new Set<string>(), roots: new Set<string>() }
}))

vi.mock("@/features/drive/hooks/useThumbnail", () => ({ useThumbnail: () => null }))
vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	desktopBridge: () => desktop.bridge,
	isDesktopApp: () => desktop.bridge !== undefined
}))
vi.mock("@/features/offline/lib/offlineStore", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/offline/lib/offlineStore")>()),
	useOfflineHas: (set: keyof typeof marks, uuid: string) => marks[set].has(uuid)
}))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { DriveRow } from "@/features/drive/components/driveRow"
import { DriveTile } from "@/features/drive/components/driveTile"
import { testUuid } from "@/tests/support/uuid"
import { offlineItemsQueryOptions } from "@/features/offline/queries/offline"

const FILE = narrowItem({
	uuid: testUuid("file"),
	parent: testUuid("parent"),
	size: 10n,
	favorited: true,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 0n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: {
		type: "decoded",
		data: { name: "budget.xlsx", mime: "application/vnd.ms-excel", key: "k", size: 10n, version: 2, created: 0n, modified: 0n }
	}
} as unknown as File)

const DIRECTORY = narrowItem({
	uuid: testUuid("dir"),
	parent: testUuid("parent"),
	color: "default",
	timestamp: 0n,
	favorited: false,
	meta: { type: "decoded", data: { name: "Contracts" } }
} satisfies Dir)

function offlineItem(uuid: string, state: DesktopOfflineItemState): DesktopOfflineItem {
	return {
		uuid,
		kind: "directory",
		scope: "own",
		name: "Contracts",
		parentUuid: null,
		markedAt: 0,
		state,
		error: null,
		size: 0,
		files: 1,
		storedFiles: state === "ready" ? 1 : 0,
		stableUuid: null
	}
}

const items = vi.fn<() => Promise<{ ok: true; value: DesktopOfflineItem[] }>>()

function cellProps(item: DriveItem) {
	return {
		item,
		index: 0,
		total: 1,
		selected: false,
		active: false,
		variant: "drive" as const,
		splat: testUuid("parent"),
		selectedItems: [],
		onPointerSelect: () => undefined,
		onCursorMove: () => undefined,
		onOpen: () => undefined,
		onDialogAction: () => undefined,
		destinationActions: () => ({
			newDirectory: () => undefined,
			newTextFile: () => undefined,
			newOffice: () => undefined,
			pickFiles: () => undefined,
			pickDirectory: () => undefined
		}),
		registerRef: () => undefined
	}
}

let client = new QueryClient()

function withClient(element: ReactElement): ReactElement {
	return createElement(QueryClientProvider, { client }, element)
}

// Until the store's items arrived and every observer rendered them.
async function itemsSettled(): Promise<void> {
	await waitFor(() => {
		expect(client.getQueryState(offlineItemsQueryOptions().queryKey)?.status).toBe("success")
	})
	await act(() => Promise.resolve())
}

function renderRow(item: DriveItem): HTMLElement {
	render(withClient(createElement(DriveRow, { ...cellProps(item), start: 0, directorySize: undefined })))

	return screen.getByRole("option")
}

function renderTile(item: DriveItem): HTMLElement {
	render(withClient(createElement(DriveTile, cellProps(item))))

	return screen.getByRole("option")
}

function badgeOf(cell: HTMLElement): HTMLElement | null {
	return cell.querySelector("[data-offline-badge]")
}

beforeEach(() => {
	client = new QueryClient()
	desktop.bridge = { offline: { items } }
	items.mockResolvedValue({ ok: true, value: [] })
})

afterEach(() => {
	cleanup()

	for (const set of Object.values(marks)) {
		set.clear()
	}

	items.mockReset()
})

describe("the offline badge", () => {
	it("a stored file's row shows the icon before the star and its tile the corner dot", () => {
		marks.files.add(FILE.data.uuid)
		marks.roots.add(FILE.data.uuid)

		const row = renderRow(FILE)
		const badge = badgeOf(row)
		const star = row.querySelector("svg.lucide-star")

		expect(badge).not.toBeNull()
		expect(badge?.textContent).toBe("Available offline")
		expect(badge?.getAttribute("title")).toBe("Available offline")
		expect(star).not.toBeNull()
		expect(badge !== null && star !== null && badge.compareDocumentPosition(star) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

		cleanup()

		const tile = renderTile(FILE)
		const dot = badgeOf(tile)

		expect(dot).not.toBeNull()
		expect(dot?.className).toContain("bottom-1")
		expect(dot?.className).toContain("left-1")
		expect(dot?.textContent).toBe("Available offline")
		// Files never read the store's items.
		expect(items).not.toHaveBeenCalled()
	})

	it("a marked file still downloading shows none", () => {
		marks.roots.add(FILE.data.uuid)

		expect(badgeOf(renderRow(FILE))).toBeNull()
		cleanup()
		expect(badgeOf(renderTile(FILE))).toBeNull()
	})

	it("a marked directory shows the badge once ready, not while downloading", async () => {
		marks.roots.add(DIRECTORY.data.uuid)
		marks.directories.add(DIRECTORY.data.uuid)
		items.mockResolvedValue({ ok: true, value: [offlineItem(DIRECTORY.data.uuid, "downloading")] })

		const downloading = renderRow(DIRECTORY)

		await itemsSettled()
		expect(badgeOf(downloading)).toBeNull()

		cleanup()
		client = new QueryClient()
		items.mockResolvedValue({ ok: true, value: [offlineItem(DIRECTORY.data.uuid, "ready")] })

		const ready = renderRow(DIRECTORY)

		await waitFor(() => {
			expect(badgeOf(ready)).not.toBeNull()
		})

		cleanup()

		const tile = renderTile(DIRECTORY)

		await waitFor(() => {
			expect(badgeOf(tile)).not.toBeNull()
		})
	})

	it("a second marked directory row reads the held items, not the store again", async () => {
		marks.roots.add(DIRECTORY.data.uuid)
		marks.directories.add(DIRECTORY.data.uuid)
		items.mockResolvedValue({ ok: true, value: [offlineItem(DIRECTORY.data.uuid, "ready")] })

		renderRow(DIRECTORY)
		await itemsSettled()
		cleanup()

		const again = renderRow(DIRECTORY)

		await act(() => Promise.resolve())
		expect(badgeOf(again)).not.toBeNull()
		// Only the store's events refresh it.
		expect(items).toHaveBeenCalledTimes(1)
	})

	it("a directory inside a marked tree shows none", async () => {
		marks.directories.add(DIRECTORY.data.uuid)
		items.mockResolvedValue({ ok: true, value: [offlineItem(testUuid("root"), "ready")] })

		const row = renderRow(DIRECTORY)

		await act(() => Promise.resolve())
		expect(badgeOf(row)).toBeNull()
		// Not a marked root: the store's items are never read for it.
		expect(items).not.toHaveBeenCalled()
	})

	it("a browser shows none", () => {
		desktop.bridge = undefined
		marks.files.add(FILE.data.uuid)
		marks.roots.add(DIRECTORY.data.uuid)

		expect(badgeOf(renderRow(FILE))).toBeNull()
		cleanup()
		expect(badgeOf(renderTile(FILE))).toBeNull()
		cleanup()
		expect(badgeOf(renderRow(DIRECTORY))).toBeNull()
		expect(items).not.toHaveBeenCalled()
	})
})
