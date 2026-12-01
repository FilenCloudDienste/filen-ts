// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { DesktopPlatform } from "@filen/shared/desktop"

// lib/desktop.ts reads the bridge once at module load, so each platform gets a fresh module graph.
async function renderStrip(platform: DesktopPlatform | undefined) {
	vi.resetModules()

	Object.defineProperty(window, "desktop", {
		configurable: true,
		value:
			platform === undefined
				? undefined
				: { platform, onWindowState: () => () => undefined, setTitleBarColors: vi.fn(), setWindowLayerOpen: vi.fn() }
	})

	const { TitleStrip } = await import("@/features/shell/components/titleStrip")

	return render(<TitleStrip />)
}

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(window, "desktop")
})

describe("TitleStrip", () => {
	it.each(["win32", "linux"] as const)("shows the muted Filen wordmark on %s", async platform => {
		const { container } = await renderStrip(platform)
		const wordmark = screen.getByText("Filen")

		expect(wordmark.className).toContain("text-muted-foreground")
		expect(wordmark.getAttribute("aria-hidden")).toBe("true")

		const band = container.firstElementChild

		expect(band?.className).toContain("app-region-drag")
		expect(band?.className).toContain("overflow-hidden")
		// The shell's own strip height, held while a layer is open (lib/desktop.ts), never the live overlay height.
		expect(band?.className).toContain("h-(--shell-strip-height)")
	})

	it("shows no wordmark on macOS or in a browser", async () => {
		await renderStrip("darwin")

		expect(screen.queryByText("Filen")).toBeNull()

		cleanup()
		await renderStrip(undefined)

		expect(screen.queryByText("Filen")).toBeNull()
	})
})
