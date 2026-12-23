// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { cleanup, render, screen } from "@testing-library/react"
import type { DesktopMountsCache, DesktopMountsOverview } from "@filen/shared/desktop"

// The drive page's cache rows: the size only once it is measured, and files left behind by a switched-off drive told
// apart from uploads that run.

const refreshCacheUsage = vi.hoisted(() => vi.fn())

vi.mock("@/lib/desktop", () => ({
	desktopBridge: () => ({ mounts: { refreshCacheUsage }, fileProvider: { supported: false } }),
	desktopPlatform: () => "linux"
}))
vi.mock("@/features/mounts/components/mountsPage", () => {
	const passThrough = ({ children }: { children: unknown }) => children

	return { HeroSection: passThrough, MountsPage: passThrough, MountsNoticeBanner: () => null, RoleErrorCallout: () => null }
})
vi.mock("@/features/mounts/components/fuseCallout", () => ({ FuseCallout: () => null }))

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { useMountsStore } from "@/features/mounts/lib/mountsStore"
import { DrivePage } from "@/features/mounts/components/drivePage"

registerAllActions()

function show(cache: Partial<DesktopMountsCache>): void {
	const overview: DesktopMountsOverview = {
		host: { state: "running" },
		available: true,
		fuse: { state: "ready", provider: "fuse3" },
		fuseGap: null,
		drive: { enabled: false, state: "off", mountPoint: "/home/a/Filen", driveLetter: null, readOnly: false, error: null },
		serves: [],
		protocols: ["webdav"],
		cache: { usedBytes: null, freeBytes: null, pendingUploads: 0, erroredFiles: 0, ...cache },
		tuning: { cacheMaxGiB: 32, cacheMinFreeGiB: 16, cacheMaxAgeHours: 720, dirCacheSeconds: 15 },
		notices: []
	}

	useMountsStore.setState({ overview })
	render(createElement(DrivePage))
}

beforeEach(() => {
	refreshCacheUsage.mockClear()
})

afterEach(cleanup)

describe("the drive page's cache rows", () => {
	it("shows no size until one is measured, and asks for it", () => {
		show({})
		expect(screen.queryByText(/free on this disk/)).toBeNull()
		expect(refreshCacheUsage).toHaveBeenCalledTimes(1)
	})

	it("shows the measured size", () => {
		show({ usedBytes: 0, freeBytes: 1024 })
		expect(screen.getByText(/free on this disk/)).not.toBeNull()
	})

	it("says that files a switched-off drive left behind wait for it, not that they upload", () => {
		show({ parkedUploads: 42 })
		expect(screen.getByText(/^42 files upload when the drive or a server that isn't read-only is on again/)).not.toBeNull()
		expect(screen.queryByText(/Keep Filen open/)).toBeNull()
	})

	it("offers no clear while uploads run, but one for files left behind, whose count may be out of date", () => {
		show({ pendingUploads: 1 })
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Clear the cache" }).disabled).toBe(true)
		expect(screen.getByText("Can't be cleared while files are waiting to upload.")).not.toBeNull()
		cleanup()

		show({ parkedUploads: 1 })
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Clear the cache" }).disabled).toBe(false)
	})
})
