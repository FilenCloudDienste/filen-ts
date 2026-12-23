// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { cleanup, render, renderHook, screen } from "@testing-library/react"

// The body's Download agrees with its host's offline: enabled where the host's download runs offline (the drive
// overlay, saving bytes the preview holds), disabled where it always needs the network (a nested archive entry or
// attachment, whose header Download is disabled too).

const harness = vi.hoisted(() => ({ online: true }))

vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => harness.online }))

import "@/lib/i18n"
import { PreviewDownloadableProvider, usePreviewDownloadOfflineBlocked } from "@/features/preview/lib/accessMode"
import { PreviewDownloadButton } from "@/features/preview/components/previewErrorState"

afterEach(() => {
	cleanup()
	harness.online = true
})

function shown(runsOffline: boolean | undefined): HTMLElement {
	render(
		createElement(PreviewDownloadableProvider, {
			downloadable: true,
			onDownload: vi.fn(),
			runsOffline,
			children: createElement(PreviewDownloadButton)
		})
	)

	return screen.getByRole("button", { name: "Download" })
}

describe("PreviewDownloadButton offline", () => {
	it("is disabled with the offline reason where the host's download needs the network", () => {
		harness.online = false

		const button = shown(undefined)

		expect(button.getAttribute("aria-disabled")).toBe("true")
		expect(button.getAttribute("title")).toBe("Unavailable while offline")
	})

	it("stays enabled where the host's download runs offline", () => {
		harness.online = false

		expect(shown(true).hasAttribute("aria-disabled")).toBe(false)
	})

	it("is enabled online either way", () => {
		expect(shown(undefined).hasAttribute("aria-disabled")).toBe(false)
	})
})

// The one check every Download entry (the body button, the viewers' File menus) reads.
describe("usePreviewDownloadOfflineBlocked", () => {
	function blocked(runsOffline: boolean | undefined): boolean {
		return renderHook(() => usePreviewDownloadOfflineBlocked(), {
			wrapper: ({ children }) =>
				createElement(PreviewDownloadableProvider, { downloadable: true, onDownload: vi.fn(), runsOffline, children })
		}).result.current
	}

	it("blocks offline only where the host's download needs the network", () => {
		expect(blocked(undefined)).toBe(false)
		expect(blocked(true)).toBe(false)

		harness.online = false

		expect(blocked(undefined)).toBe(true)
		expect(blocked(true)).toBe(false)
	})
})
