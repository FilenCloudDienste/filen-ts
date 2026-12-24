// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router"
import type { DesktopSyncOverview, DesktopSyncPair } from "@filen/shared/desktop"
import "@/lib/i18n"

// A pair's id changes when the engine takes it ("legacy:<uuid>" to its own) or loses it in a reset. The open page and the
// remembered last opened pair follow it. Runs on a real router with the Sync routes.

const { sync, lastOpened, detail } = vi.hoisted(() => ({
	sync: { onOverview: vi.fn(), overview: vi.fn(() => new Promise(() => undefined)) },
	lastOpened: { stored: null as string | null, remember: vi.fn() },
	detail: { rendered: [] as string[] }
}))

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ sync }) }))
vi.mock("@/features/shell/lib/lastOpened", () => ({
	readLastOpened: () => Promise.resolve(lastOpened.stored),
	useLastOpened: () => lastOpened.stored,
	rememberLastOpened: lastOpened.remember
}))
vi.mock("@/features/sync/components/syncPairDetail", () => ({
	SyncPairDetail: ({ pair, tab }: { pair: DesktopSyncPair; tab: string }) => {
		detail.rendered.push(pair.id)

		return <div data-testid="pair">{`${pair.id} ${tab}`}</div>
	}
}))

const { loadSync, useSyncStore } = await import("@/features/sync/lib/syncStore")
const { Route: IndexRoute } = await import("@/routes/_app/sync.index")
const { Route: PairRoute } = await import("@/routes/_app/sync.$pairId")
const { Route: TabRoute } = await import("@/routes/_app/sync.$pairId.$tab")

const MISSING = "This sync pair no longer exists"

const PAIR: DesktopSyncPair = {
	id: "legacy:x",
	name: "Documents",
	localRoot: "/a",
	remoteRoot: "root-a",
	mode: "twoWay",
	paused: false,
	phase: "waitingForRoot",
	progress: null,
	transfers: [],
	lastSyncedAt: null,
	retrying: false,
	retryId: 0,
	retryOutcome: null,
	problemsRevision: null,
	lastError: null,
	issues: { conflicts: 0, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
	degraded: { local: null, remote: null },
	review: null,
	notices: [],
	stage: null,
	halted: null,
	refused: null,
	rootProblem: null,
	holds: [],
	info: []
}

// Refused by the engine: it has the cloud directory of PAIR.
const REFUSED: DesktopSyncPair = {
	...PAIR,
	id: "legacy:y",
	localRoot: "/b",
	phase: "unsupported",
	notices: ["refusedRemoteOverlap"]
}

loadSync()

const listener = sync.onOverview.mock.calls[0]?.[0] as (overview: DesktopSyncOverview) => void

function push(...pairs: DesktopSyncPair[]): void {
	act(() => {
		listener({ host: { state: "running" }, importNote: null, pairs })
	})
}

async function open(path: string) {
	const root = createRootRoute({ component: Outlet })
	const app = createRoute({ getParentRoute: () => root, id: "_app", component: Outlet })
	const section = createRoute({ getParentRoute: () => app, path: "/sync", component: Outlet })
	const index = IndexRoute.update({ id: "/", path: "/", getParentRoute: () => section } as never)
	const pair = PairRoute.update({ id: "/$pairId", path: "/$pairId", getParentRoute: () => section } as never)
	const tab = TabRoute.update({ id: "/$tab", path: "/$tab", getParentRoute: () => pair } as never)

	pair.addChildren([tab] as never)
	section.addChildren([index, pair] as never)
	app.addChildren([section] as never)

	const router = createRouter({
		routeTree: root.addChildren([app]),
		history: createMemoryHistory({ initialEntries: ["/before", path], initialIndex: 1 })
	})

	// The app's registered route tree types RouterProvider; this one holds the Sync routes only.
	render(<RouterProvider router={router as never} />)
	await waitFor(() => {
		expect(router.state.status).toBe("idle")
	})

	return router
}

beforeEach(() => {
	vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
	useSyncStore.setState(useSyncStore.getInitialState(), true)
	lastOpened.stored = null
	detail.rendered = []
})

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("a sync pair whose id changes", () => {
	it("keeps its page and tab open without telling it is gone", async () => {
		push(PAIR)

		const router = await open("/sync/legacy%3Ax/settings")

		expect(screen.getByTestId("pair").textContent).toBe("legacy:x settings")

		detail.rendered = []
		push({ ...PAIR, id: "3", localRoot: "/private/a", remoteRoot: "ROOT-A", phase: "preparing" })
		expect(screen.queryByText(MISSING)).toBeNull()
		// Not under the old address: the tabs and the sidebar go by its id.
		expect(detail.rendered).toEqual([])

		await waitFor(() => {
			expect(screen.getByTestId("pair").textContent).toBe("3 settings")
		})
		expect(router.state.location.pathname).toBe("/sync/3/settings")
		expect(router.history.length).toBe(2)
		expect(lastOpened.remember).toHaveBeenLastCalledWith("sync", "3")
	})

	it("stays on the default tab's address", async () => {
		push(PAIR)

		const router = await open("/sync/legacy%3Ax")

		push({ ...PAIR, id: "3" })
		await waitFor(() => {
			expect(screen.getByTestId("pair").textContent).toBe("3 activity")
		})
		expect(router.state.location.pathname).toBe("/sync/3")
	})

	it("opens under its id from a last opened one that went stale meanwhile", async () => {
		lastOpened.stored = "legacy:x"
		push(PAIR)
		push({ ...PAIR, id: "3" })

		const router = await open("/sync")

		await waitFor(() => {
			expect(screen.getByTestId("pair").textContent).toBe("3 activity")
		})
		expect(router.state.location.pathname).toBe("/sync/3")
	})

	it("leaves its earlier id to the pair that has it now", async () => {
		const other = { ...PAIR, id: "2", localRoot: "/c", remoteRoot: "root-c" }

		lastOpened.stored = "2"
		push({ ...PAIR, id: "2" })
		push({ ...PAIR, id: "remote:root-a" })
		push({ ...PAIR, id: "1" })
		push({ ...PAIR, id: "1" }, other)

		const router = await open("/sync")

		await waitFor(() => {
			expect(screen.getByTestId("pair").textContent).toBe("2 activity")
		})

		// Removed: its page does not move to the pair that had the id before.
		push({ ...PAIR, id: "1" })
		expect(screen.getByText(MISSING)).toBeDefined()
		expect(router.state.location.pathname).toBe("/sync/2")
	})

	it("is not mistaken for a refused pair with the same cloud directory", async () => {
		push(REFUSED, PAIR)

		const router = await open("/sync/legacy%3Ax")

		push(REFUSED, { ...PAIR, id: "3" })
		await waitFor(() => {
			expect(router.state.location.pathname).toBe("/sync/3")
		})
	})
})

describe("a sync pair that is gone", () => {
	it("shows the placeholder", async () => {
		push(PAIR, { ...PAIR, id: "2", remoteRoot: "root-b" })

		const router = await open("/sync/legacy%3Ax")

		push({ ...PAIR, id: "2", remoteRoot: "root-b" })
		expect(screen.getByText(MISSING)).toBeDefined()
		expect(router.state.location.pathname).toBe("/sync/legacy%3Ax")
	})

	it("shows the placeholder though the pair it was refused for has its cloud directory", async () => {
		push({ ...PAIR, id: "3" }, REFUSED)

		const router = await open("/sync/legacy%3Ay")

		push({ ...PAIR, id: "3" })
		expect(screen.getByText(MISSING)).toBeDefined()
		expect(router.state.location.pathname).toBe("/sync/legacy%3Ay")
	})
})
