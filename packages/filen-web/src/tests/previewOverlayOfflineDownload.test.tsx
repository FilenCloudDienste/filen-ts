// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { File } from "@filen/sdk-rs"
import type { DriveItem } from "@/features/drive/lib/item"

// The header's Download stays offered offline: the drive download path saves a file whose bytes the preview holds
// without the network and refuses the rest itself (startDownloads), as a public link's file page does.

const harness = vi.hoisted(() => ({ online: true, startDownloads: vi.fn((_items: DriveItem[]) => Promise.resolve()) }))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => harness.online }))
vi.mock("@/features/drive/lib/download", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/download")>("@/features/drive/lib/download")),
	startDownloads: harness.startDownloads
}))

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { liveActionIds, runLiveAction } from "@/lib/keymap/liveActions"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"

registerAllActions()

const UUID: File["uuid"] = "11111111-1111-1111-1111-111111111111"

function blob(): DriveItem {
	return narrowItem({
		uuid: UUID,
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
			data: { name: "data.bin", mime: "application/octet-stream", modified: 1_700_000_000_000n, size: 1_024n, key: "key", version: 2 }
		}
	})
}

afterEach(() => {
	cleanup()
	harness.online = true
	harness.startDownloads.mockClear()
})

describe("PreviewOverlay — Download offline", () => {
	it("keeps the button and preview.download offered offline, handing the download to startDownloads", async () => {
		harness.online = false
		render(
			createElement(PreviewOverlay, {
				variant: "drive",
				items: [blob()],
				index: 0,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})
		)

		// The header's, and the body's for a file the preview cannot show.
		const buttons = await screen.findAllByRole("button", { name: "Download" })
		const [button] = buttons

		expect(buttons).toHaveLength(2)

		for (const each of buttons) {
			expect(each.hasAttribute("disabled")).toBe(false)
			expect(each.getAttribute("aria-disabled")).not.toBe("true")
		}

		if (button === undefined) {
			return
		}

		await act(async () => {
			fireEvent.click(button)
			await Promise.resolve()
		})
		expect(harness.startDownloads).toHaveBeenCalledTimes(1)
		expect(harness.startDownloads.mock.calls[0]?.[0].map(item => item.data.uuid)).toEqual([UUID])

		expect(liveActionIds(null)).toContain("preview.download")
		act(() => {
			runLiveAction("preview.download", null)
		})
		expect(harness.startDownloads).toHaveBeenCalledTimes(2)
	})
})
