// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { DriveItem } from "@/features/drive/lib/item"

// The preview's Download key, which shares Mod+S with Save by default: it downloads wherever that key saves nothing (a
// picture or a video being viewed), and always when moved to a key of its own. The Download button names the key only
// where it downloads.

const harness = vi.hoisted(() => ({
	startDownloads: vi.fn((_items: DriveItem[]) => Promise.resolve()),
	// The image editor's opening, held until the test ends it.
	entering: Promise.withResolvers<{ status: "cancelled" }>()
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: new Proxy({}, { get: (_target, key) => (key === "then" ? undefined : () => Promise.resolve(undefined)) })
}))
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
vi.mock("@/features/preview/components/previewBody", () => ({ PreviewBody: () => null }))
vi.mock("@/features/preview/imageEdit/editSession", () => ({ enterImageEdit: () => harness.entering.promise }))

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { runLiveAction } from "@/lib/keymap/liveActions"
import { resetOverrides, setUserCombo } from "@/lib/keymap/registry"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"

registerAllActions()

function file(name: string, mime: string): DriveItem {
	return narrowItem({
		uuid: "11111111-1111-1111-1111-111111111111",
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime, modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 } }
	})
}

const TOOLTIP_WAIT = { timeout: 4_000 }

const PHOTO = file("photo.jpg", "image/jpeg")
const CLIP = file("clip.mp4", "video/mp4")
const NOTES = file("notes.txt", "text/plain")
const DECK = file("deck.ppt", "application/vnd.ms-powerpoint")

async function shown(item: DriveItem): Promise<HTMLElement> {
	render(
		createElement(PreviewOverlay, {
			variant: "drive",
			items: [item],
			index: 0,
			onStep: vi.fn(),
			onClose: vi.fn(),
			onItemRemoved: vi.fn()
		})
	)

	return await screen.findByRole("button", { name: "Download" })
}

// Ctrl+`key` where focus is; whether the page kept the browser's own default from running.
function press(key: string): boolean {
	let prevented = false

	act(() => {
		prevented = !fireEvent.keyDown(document.activeElement ?? document.body, { key, code: `Key${key.toUpperCase()}`, ctrlKey: true })
	})

	return prevented
}

async function tooltipOf(button: HTMLElement): Promise<string> {
	// The dialog takes the focus as it opens, which would close the tooltip again.
	await waitFor(() => {
		expect(document.activeElement).toBe(button.closest('[role="dialog"]'))
	}, TOOLTIP_WAIT)
	act(() => {
		button.focus()
	})

	return await waitFor(() => {
		const tooltip = document.querySelector('[data-slot="tooltip-content"]')

		if (tooltip === null) {
			throw new Error("no tooltip")
		}

		return tooltip.textContent
	}, TOOLTIP_WAIT)
}

beforeEach(() => {
	vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
	)
})

afterEach(async () => {
	cleanup()
	await resetOverrides()
	vi.restoreAllMocks()
	harness.startDownloads.mockClear()
	harness.entering = Promise.withResolvers()
})

describe("PreviewOverlay — Download key", () => {
	for (const item of [PHOTO, CLIP]) {
		it(`downloads ${item.type === "file" ? (item.data.decryptedMeta?.name ?? "") : ""} on Ctrl+S while it is only viewed`, async () => {
			await shown(item)

			expect(press("s")).toBe(true)
			expect(harness.startDownloads).toHaveBeenCalledTimes(1)
		})
	}

	it("keeps Ctrl+S as the save key of a file that is edited in place", async () => {
		await shown(NOTES)

		expect(press("s")).toBe(true)
		expect(harness.startDownloads).not.toHaveBeenCalled()
	})

	it("downloads a file edited in place on a key of its own, and from the command palette", async () => {
		await act(() => setUserCombo("preview.download", "mod+d"))
		await shown(NOTES)

		expect(press("d")).toBe(true)
		expect(harness.startDownloads).toHaveBeenCalledTimes(1)

		act(() => {
			runLiveAction("preview.download", null)
		})
		expect(harness.startDownloads).toHaveBeenCalledTimes(2)
	})

	it("downloads nothing while the image editor opens", async () => {
		await shown(PHOTO)
		act(() => {
			fireEvent.click(screen.getByRole("button", { name: "Edit" }))
		})

		expect(press("s")).toBe(true)
		expect(harness.startDownloads).not.toHaveBeenCalled()

		await act(async () => {
			harness.entering.resolve({ status: "cancelled" })
			await harness.entering.promise
		})
		press("s")
		expect(harness.startDownloads).toHaveBeenCalledTimes(1)
	})

	it("names the key on the Download button of a file it downloads", async () => {
		expect(await tooltipOf(await shown(PHOTO))).toMatch(/Control S/iu)
	})

	for (const [label, item] of [
		["file edited in place", NOTES],
		["PowerPoint 97–2003 deck", DECK]
	] as const) {
		it(`names no key on the Download button of a ${label}, which that key saves`, async () => {
			expect(await tooltipOf(await shown(item))).toBe("Download")
		})
	}

	it("names a Download key of its own on the button of a file edited in place", async () => {
		await act(() => setUserCombo("preview.download", "mod+d"))

		expect(await tooltipOf(await shown(NOTES))).toMatch(/Control D/iu)
	})
})
