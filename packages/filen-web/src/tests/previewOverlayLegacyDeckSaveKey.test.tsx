// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { File } from "@filen/sdk-rs"
import type { PresentationSessionApi } from "@filen/office/dom/presentation"
import type { DriveItem } from "@/features/drive/lib/item"

// The preview's save key over a PowerPoint 97–2003 deck that may be saved beside its file: Ctrl+S (Cmd+S on a Mac)
// asks the Save as .pptx question instead of downloading the file, once however often it is pressed. Any other
// view-only file keeps the key as its download.

const harness = vi.hoisted(() => ({
	startDownloads: vi.fn((_items: DriveItem[]) => Promise.resolve()),
	saveConvertedCopy: vi.fn((_copy: unknown, _target: string, _options?: unknown) => Promise.resolve(true))
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/lib/storage/adapter", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/storage/adapter")>()),
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve()
}))
vi.mock("@/features/drive/lib/download", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/download")>("@/features/drive/lib/download")),
	startDownloads: harness.startDownloads
}))
vi.mock("@/features/presentation/lib/presentationConvert", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/presentation/lib/presentationConvert")>()),
	saveConvertedCopy: harness.saveConvertedCopy
}))
// The deck surface as far as the save key goes: its legacy bar, for a deck whose copy may be saved beside it.
vi.mock("@/features/presentation/components/presentationViewer", async () => {
	const { LegacyPresentationBar } = await vi.importActual<typeof import("@/features/presentation/components/legacyView")>(
		"@/features/presentation/components/legacyView"
	)
	const session = {} as PresentationSessionApi

	return {
		PresentationViewer: ({ item, onOpenFile }: { item: DriveItem; onOpenFile?: (item: DriveItem) => void }) =>
			createElement(LegacyPresentationBar, {
				format: "ppt",
				saveCopy: { item, session, encrypted: false, onOpenFile }
			})
	}
})

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { resetOverrides, setUserCombo } from "@/lib/keymap/registry"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"

registerAllActions()

function file(uuid: File["uuid"], name: string, mime: string): DriveItem {
	return narrowItem({
		uuid,
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: {
			type: "decoded",
			data: { name, mime, modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		}
	})
}

const DECK = file("11111111-1111-1111-1111-000000000001", "deck.ppt", "application/vnd.ms-powerpoint")
const BLOB = file("11111111-1111-1111-1111-000000000002", "data.bin", "application/octet-stream")

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

afterEach(async () => {
	cleanup()
	await resetOverrides()
	vi.restoreAllMocks()
	harness.startDownloads.mockClear()
	harness.saveConvertedCopy.mockClear()
})

function overlay(items: DriveItem[], index: number) {
	return createElement(PreviewOverlay, {
		variant: "drive" as const,
		items,
		index,
		onStep: vi.fn(),
		onClose: vi.fn(),
		onItemRemoved: vi.fn()
	})
}

function shown(item: DriveItem): void {
	render(overlay([item], 0))
}

// The platform's Mod+`key`, pressed where focus is; returns whether the page kept the browser's own default.
function pressSave(platform: "mac" | "windows", key = "s"): boolean {
	const target = document.activeElement ?? document.body
	let prevented = false

	act(() => {
		prevented = !fireEvent.keyDown(target, {
			key,
			code: `Key${key.toUpperCase()}`,
			...(platform === "mac" ? { metaKey: true } : { ctrlKey: true })
		})
	})

	return prevented
}

describe("PreviewOverlay — save key on a PowerPoint 97–2003 deck", () => {
	for (const [platform, agent, label] of [
		["windows", WINDOWS, "Ctrl+S"],
		["mac", MAC, "Cmd+S"]
	] as const) {
		it(`${label} asks the Save as .pptx question once and downloads nothing`, async () => {
			vi.spyOn(navigator, "userAgent", "get").mockReturnValue(agent)
			shown(DECK)
			await screen.findByRole("status", { name: "Legacy format" })

			expect(screen.queryByRole("alertdialog")).toBeNull()
			expect(pressSave(platform)).toBe(true)

			const dialog = await screen.findByRole("alertdialog")

			expect(dialog.textContent).toContain("Save in the current PowerPoint format?")

			// Again, with focus in the question and from the page under it.
			pressSave(platform)
			act(() => {
				fireEvent.keyDown(document.body, {
					key: "s",
					code: "KeyS",
					...(platform === "mac" ? { metaKey: true } : { ctrlKey: true })
				})
			})

			expect(screen.getAllByRole("alertdialog")).toHaveLength(1)
			expect(harness.startDownloads).not.toHaveBeenCalled()
		})
	}

	it("asks on the save key as the user rebound it", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS)
		await act(() => setUserCombo("preview.save", "mod+e"))
		shown(DECK)
		await screen.findByRole("status", { name: "Legacy format" })

		pressSave("windows", "e")

		expect((await screen.findByRole("alertdialog")).textContent).toContain("Save in the current PowerPoint format?")
		expect(harness.startDownloads).not.toHaveBeenCalled()
	})

	it("keeps a Download key the user moved off the save key as the deck's download", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS)
		await act(() => setUserCombo("preview.download", "mod+d"))
		shown(DECK)
		await screen.findByRole("status", { name: "Legacy format" })

		expect(pressSave("windows", "d")).toBe(true)
		expect(harness.startDownloads).toHaveBeenCalledTimes(1)
		expect(harness.startDownloads.mock.calls[0]?.[0].map(item => item.data.uuid)).toEqual([DECK.data.uuid])
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("downloads the deck on the Download key once the save key moved off it", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS)
		await act(() => setUserCombo("preview.save", "mod+e"))
		shown(DECK)
		await screen.findByRole("status", { name: "Legacy format" })

		pressSave("windows")

		expect(harness.startDownloads).toHaveBeenCalledTimes(1)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("saves without asking again once the session's first save answered the question", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS)
		shown(DECK)
		await screen.findByRole("status", { name: "Legacy format" })

		pressSave("windows")
		const dialog = await screen.findByRole("alertdialog")

		act(() => {
			fireEvent.click(within(dialog).getByRole("button", { name: "Save as new .pptx" }))
		})
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(harness.saveConvertedCopy).toHaveBeenCalledTimes(1)

		pressSave("windows")

		await waitFor(() => {
			expect(harness.saveConvertedCopy).toHaveBeenCalledTimes(2)
		})
		expect(harness.saveConvertedCopy.mock.calls[1]?.[1]).toBe("pptx")
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(harness.startDownloads).not.toHaveBeenCalled()
	})

	it("gives the save key back to the download once the deck is stepped away from", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS)
		const view = render(overlay([DECK, BLOB], 0))
		await screen.findByRole("status", { name: "Legacy format" })

		view.rerender(overlay([DECK, BLOB], 1))
		await waitFor(() => {
			expect(screen.queryByRole("status", { name: "Legacy format" })).toBeNull()
		})

		expect(pressSave("windows")).toBe(true)
		expect(harness.startDownloads).toHaveBeenCalledTimes(1)
		expect(harness.startDownloads.mock.calls[0]?.[0].map(item => item.data.uuid)).toEqual([BLOB.data.uuid])
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("keeps the save key as the download of any other view-only file", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(WINDOWS)
		shown(BLOB)
		await screen.findAllByRole("button", { name: "Download" })

		expect(pressSave("windows")).toBe(true)
		expect(harness.startDownloads).toHaveBeenCalledTimes(1)
		expect(harness.startDownloads.mock.calls[0]?.[0].map(item => item.data.uuid)).toEqual([BLOB.data.uuid])
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})
})
