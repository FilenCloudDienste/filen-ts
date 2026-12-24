// @vitest-environment jsdom

// The drive sidebar's Offline entry: the desktop app only, with the offline store's error count.
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import type { DesktopOfflineStatus } from "@filen/shared/desktop"
import "@/lib/i18n"

const { desktop, status } = vi.hoisted(() => ({
	desktop: { present: true },
	status: { current: null as DesktopOfflineStatus | null }
}))

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	isDesktopApp: () => desktop.present
}))
vi.mock("@/features/offline/lib/offlineStore", () => ({ isStoredFile: () => false, useOfflineStatus: () => status.current }))
vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
		<a
			href={to}
			className={className}
		>
			{children}
		</a>
	),
	useNavigate: () => vi.fn(),
	useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => string }) =>
		select({ location: { pathname: "/recents" } })
}))
vi.mock("@/features/drive/components/directoryTreeMenu", () => ({ DirectoryTreeMenu: () => null }))
vi.mock("@/features/drive/components/directoryTree", () => ({ DirectoryTree: () => null, DirectoryTreeChevron: () => null }))
vi.mock("@/features/shell/components/storageMeter", () => ({ StorageMeter: () => null }))
vi.mock("@/features/shell/components/sidebarPanel", () => ({
	ResizableSidebarPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))

const { DriveSidebar } = await import("@/features/shell/components/driveSidebar")

afterEach(() => {
	cleanup()
})

describe("DriveSidebar Offline entry", () => {
	it("the sidebar shows Offline with the error count on desktop and nothing in a browser", () => {
		desktop.present = true
		status.current = { items: 5, errors: 3, totalBytes: 0, syncing: false }
		render(<DriveSidebar />)

		const entry = screen.getByRole("link", { name: /Offline/ })

		expect(entry.getAttribute("href")).toBe("/offline")
		expect(entry.textContent).toBe("Offline33 failed")
		// A screen reader hears what the figure counts, not a bare number.
		expect(within(entry).getByText("3").getAttribute("aria-hidden")).toBe("true")
		expect(within(entry).getByText("3 failed").className).toContain("sr-only")

		cleanup()
		status.current = { items: 5, errors: 0, totalBytes: 0, syncing: false }
		render(<DriveSidebar />)
		expect(screen.getByRole("link", { name: /Offline/ }).textContent).toBe("Offline")

		cleanup()
		desktop.present = false
		status.current = null
		render(<DriveSidebar />)
		expect(screen.queryByRole("link", { name: /Offline/ })).toBeNull()
		expect(screen.getByRole("link", { name: "Trash" })).toBeTruthy()
	})
})
