// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useEffect, useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router"
import "@/lib/i18n"

// Removing a pair through the notice of its refusal lands on the Sync index, as the other ways to remove one do, and a
// failure is told. Runs on a real router: the id of a refused pair is one its URL encodes.

const { api, toast, forgetLastOpened } = vi.hoisted(() => ({
	api: { dismissNotice: vi.fn(), dismissInfo: vi.fn() },
	toast: { error: vi.fn(), info: vi.fn() },
	forgetLastOpened: vi.fn()
}))

vi.mock("sonner", () => ({ toast }))
vi.mock("@/features/sync/lib/syncStore", () => ({ syncApi: () => api }))
vi.mock("@/features/shell/lib/lastOpened", () => ({ forgetLastOpened }))

const { InfoNotices, NoticeBanner } = await import("@/features/sync/components/noticeBanner")

const PAIR_ID = "legacy:pair-1"

// An overview without the pair, which takes the banner away.
let dropPair: () => void = () => undefined

function PairPage() {
	const [listed, setListed] = useState(true)

	useEffect(() => {
		dropPair = () => {
			setListed(false)
		}
	}, [])

	return listed ? (
		<>
			<NoticeBanner
				pairId={PAIR_ID}
				notices={["refusedLocalRoot"]}
				rootProblem={null}
			/>
			<InfoNotices
				pairId={PAIR_ID}
				notices={["localTrashNowOn"]}
			/>
		</>
	) : null
}

async function openPair() {
	const root = createRootRoute({ component: Outlet })
	const sync = createRoute({ getParentRoute: () => root, path: "sync", component: Outlet })
	const pair = createRoute({ getParentRoute: () => sync, path: "$pairId", component: PairPage })
	const tab = createRoute({ getParentRoute: () => pair, path: "$tab" })
	const router = createRouter({
		routeTree: root.addChildren([sync.addChildren([pair.addChildren([tab])])]),
		history: createMemoryHistory({ initialEntries: [`/sync/${encodeURIComponent(PAIR_ID)}/settings`] })
	})

	// The app's registered route tree types RouterProvider; this one holds the pair's routes only.
	render(<RouterProvider router={router as never} />)
	await screen.findByRole("button", { name: "Remove pair" })

	return router
}

function pendingDismissal() {
	const deferred = Promise.withResolvers<undefined>()

	api.dismissNotice.mockReturnValueOnce(deferred.promise)

	return deferred
}

beforeEach(() => {
	vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
})

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("NoticeBanner", () => {
	it("lands on the Sync index once the pair is removed", async () => {
		const dismissal = pendingDismissal()
		const router = await openPair()
		const button = screen.getByRole("button", { name: "Remove pair" })

		fireEvent.click(button)

		expect(api.dismissNotice).toHaveBeenCalledExactlyOnceWith(PAIR_ID, "refusedLocalRoot")
		expect(button.hasAttribute("disabled")).toBe(true)
		expect(forgetLastOpened).not.toHaveBeenCalled()

		dismissal.resolve(undefined)

		await waitFor(() => {
			expect(router.state.location.pathname).toBe("/sync")
		})
		expect(forgetLastOpened).toHaveBeenCalledExactlyOnceWith("sync", PAIR_ID)
		expect(toast.error).not.toHaveBeenCalled()
	})

	it("lands there though the pair's page lost the banner before the answer", async () => {
		const dismissal = pendingDismissal()
		const router = await openPair()

		fireEvent.click(screen.getByRole("button", { name: "Remove pair" }))
		act(dropPair)
		expect(screen.queryByRole("button", { name: "Remove pair" })).toBeNull()

		dismissal.resolve(undefined)

		await waitFor(() => {
			expect(router.state.location.pathname).toBe("/sync")
		})
	})

	it("leaves a user who moved on to another pair there", async () => {
		const dismissal = pendingDismissal()
		const router = await openPair()

		fireEvent.click(screen.getByRole("button", { name: "Remove pair" }))
		await act(() => router.navigate({ to: "/sync/$pairId", params: { pairId: "2" } } as never))

		dismissal.resolve(undefined)

		await waitFor(() => {
			expect(forgetLastOpened).toHaveBeenCalledExactlyOnceWith("sync", PAIR_ID)
		})
		expect(router.state.location.pathname).toBe("/sync/2")
	})

	it("tells a failed removal and stays", async () => {
		api.dismissNotice.mockRejectedValueOnce(new Error("disk full"))

		const router = await openPair()
		const before = router.state.location.pathname

		fireEvent.click(screen.getByRole("button", { name: "Remove pair" }))

		await waitFor(() => {
			expect(toast.error).toHaveBeenCalledExactlyOnceWith("Something went wrong with sync.")
		})
		expect(router.state.location.pathname).toBe(before)
		expect(forgetLastOpened).not.toHaveBeenCalled()
		expect(screen.getByRole("button", { name: "Remove pair" }).hasAttribute("disabled")).toBe(false)
	})
})

describe("InfoNotices", () => {
	it("stays on the pair, which dismissing its note keeps", async () => {
		api.dismissInfo.mockResolvedValueOnce(undefined)

		const router = await openPair()
		const before = router.state.location.pathname

		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
		await act(() => Promise.resolve())

		expect(api.dismissInfo).toHaveBeenCalledExactlyOnceWith(PAIR_ID, "localTrashNowOn")
		expect(router.state.location.pathname).toBe(before)
		expect(forgetLastOpened).not.toHaveBeenCalled()
	})
})
