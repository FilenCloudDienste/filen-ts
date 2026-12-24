// @vitest-environment jsdom

import { useContext } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"

// The Videos layout tells its pages when the open it makes is over, whether or not other devices' saves could be read.

const { open } = vi.hoisted(() => ({ open: vi.fn<() => Promise<void>>() }))

vi.mock("@tanstack/react-router", async () => {
	const { WatchStateOpenedContext } = await import("@/features/videos/lib/watchStateOpened")

	return {
		useNavigate: () => vi.fn(),
		useRouterState: () => "/videos/title/show",
		Outlet: () => <p>{useContext(WatchStateOpenedContext) ? "opened" : "opening"}</p>
	}
})
vi.mock("@/lib/keymap/useAction", () => ({ OUTSIDE_OVERLAYS: {}, useAction: vi.fn() }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/features/videos/queries/library", () => ({ useVideoLibrary: vi.fn() }))
vi.mock("@/features/videos/hooks/useVideoLibraryView", () => ({
	useVideoLibraryView: () => ({ configQuery: { status: "pending" }, roots: [] })
}))
vi.mock("@/features/videos/lib/watchState", () => ({ watchState: { open } }))
vi.mock("@/features/videos/store/useVideosDialogStore", () => ({ closeVideosDialogs: vi.fn() }))
vi.mock("@/features/videos/components/videosHeader", () => ({ VideosHeader: () => null }))
vi.mock("@/features/videos/components/videosTabs", () => ({ VideosTabs: () => null }))
vi.mock("@/features/videos/components/videosDialogsHost", () => ({ VideosDialogsHost: () => null }))

import { VideosLayout } from "@/features/videos/components/videosLayout"

let settle: { resolve: () => void; reject: (reason: Error) => void }

beforeEach(() => {
	open.mockReset()
	open.mockImplementation(
		() =>
			new Promise((resolve, reject) => {
				settle = { resolve, reject }
			})
	)
})

afterEach(cleanup)

it.each(["read", "failed"])("reports the watch state as opened once the open has %s", async outcome => {
	render(<VideosLayout />)
	expect(screen.getByText("opening")).toBeTruthy()

	await act(async () => {
		if (outcome === "read") {
			settle.resolve()
		} else {
			settle.reject(new Error("offline"))
		}

		await Promise.resolve()
	})

	expect(await screen.findByText("opened")).toBeTruthy()
	expect(open).toHaveBeenCalledTimes(1)
})
