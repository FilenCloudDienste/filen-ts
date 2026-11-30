// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ComponentType, ReactNode } from "react"
import "@/lib/i18n"

// Leaving the Sync section while addPair is still answering: the pair it answers with is removed (its plan released),
// not left behind paused, and the dialog is closed so returning does not reopen it.

const { api, closeAddPair, navigate, toast, forgetLastOpened } = vi.hoisted(() => ({
	api: {
		chooseLocalDirectory: vi.fn(),
		addPair: vi.fn(),
		replaceRemoteRoot: vi.fn(),
		removePair: vi.fn(),
		releasePlan: vi.fn(),
		startPair: vi.fn(),
		overview: vi.fn()
	},
	closeAddPair: vi.fn(),
	navigate: vi.fn(),
	toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
	forgetLastOpened: vi.fn()
}))

vi.mock("@/features/sync/lib/syncStore", () => ({
	syncApi: () => api,
	closeAddPair,
	useSyncStore: (select: (state: { addPairOpen: boolean; replaceTarget: null }) => unknown) =>
		select({ addPairOpen: false, replaceTarget: null })
}))
vi.mock("sonner", () => ({ toast }))
vi.mock("@/features/shell/lib/lastOpened", () => ({ forgetLastOpened }))
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigate,
	Outlet: () => null,
	redirect: vi.fn(),
	createFileRoute: () => (options: { component: ComponentType }) => ({ options })
}))
vi.mock("@/queries/account", () => ({ useAccountQuery: () => ({ data: { rootDirUuid: "root-uuid" } }) }))
vi.mock("@/features/drive/hooks/useDirectoryPicker", () => ({
	useDirectoryPicker: () => ({
		targetUuid: "remote-uuid",
		pathStack: ["remote-uuid"],
		listingQuery: { status: "success", data: [] },
		namesQuery: { data: { "remote-uuid": "Work" } },
		enter: vi.fn()
	})
}))
// Only the new-directory row the dialog hands it.
vi.mock("@/features/sync/components/remoteDirectoryChooser", () => ({
	RemoteDirectoryChooser: ({ leading }: { leading?: { node: ReactNode } | undefined }) => leading?.node ?? null
}))
vi.mock("@/features/sync/components/reviewCard", () => ({ ReviewSummary: () => null }))

const { AddPairDialog } = await import("@/features/sync/components/addPairDialog")
const { Route } = await import("@/routes/_app/sync")

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("AddPairDialog", () => {
	it("removes the pair addPair answers with after the dialog unmounted", async () => {
		let answer: (value: unknown) => void = () => undefined

		api.chooseLocalDirectory.mockResolvedValue({ status: "ok", id: "token", path: "/Users/a/Projects", name: "Projects", warnings: [] })
		api.addPair.mockReturnValue(
			new Promise(resolve => {
				answer = resolve
			})
		)
		api.removePair.mockResolvedValue({ ok: true, value: undefined })
		api.releasePlan.mockResolvedValue(undefined)

		const { unmount } = render(<AddPairDialog onClose={vi.fn()} />)

		fireEvent.click(screen.getByRole("button", { name: "Choose directory" }))
		await screen.findByText("/Users/a/Projects")
		fireEvent.click(screen.getByRole("button", { name: "Next" }))
		fireEvent.click(screen.getByRole("button", { name: "Next" }))
		fireEvent.click(screen.getByRole("button", { name: "Next" }))
		fireEvent.click(screen.getByRole("button", { name: "Add pair" }))

		expect(api.addPair).toHaveBeenCalledTimes(1)

		unmount()

		await act(async () => {
			answer({ ok: true, value: { pairId: "pair-1", plan: { planId: "plan-1", summary: null } } })
			await Promise.resolve()
		})

		expect(api.releasePlan).toHaveBeenCalledWith("plan-1")
		expect(api.removePair).toHaveBeenCalledWith("pair-1")
	})
})

describe("AddPairDialog new directory", () => {
	it("is offered on the remote step only, its name row over the remote listing", async () => {
		api.chooseLocalDirectory.mockResolvedValue({ status: "ok", id: "token", path: "/Users/a/Projects", name: "Projects", warnings: [] })

		render(<AddPairDialog onClose={vi.fn()} />)

		expect(screen.queryByRole("button", { name: "New directory" })).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Choose directory" }))
		await screen.findByText("/Users/a/Projects")
		fireEvent.click(screen.getByRole("button", { name: "Next" }))
		fireEvent.click(screen.getByRole("button", { name: "New directory" }))

		expect(screen.getByRole("textbox", { name: "Name of the new directory" })).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Next" }))

		expect(screen.queryByRole("button", { name: "New directory" })).toBeNull()
	})
})

describe("AddPairDialog replacing a cloud directory", () => {
	const REPLACE = { pairId: "3" }
	const CANCELLED = "The sync pair was removed. The files on this device are kept, and you can set up the sync again anytime."

	it("replaces the cloud directory of a pair from the remote step, never choosing a local directory", async () => {
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7", plan: null } })

		render(
			<AddPairDialog
				replace={REPLACE}
				onClose={vi.fn()}
			/>
		)

		expect(screen.getByText("Choose another cloud directory")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Choose directory" })).toBeNull()
		expect(screen.queryByRole("button", { name: "Back" })).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))

		await screen.findByText(/The old sync pair is already removed/)
		expect(api.replaceRemoteRoot).toHaveBeenCalledWith("3", "remote-uuid")
		expect(api.addPair).not.toHaveBeenCalled()
		expect(api.chooseLocalDirectory).not.toHaveBeenCalled()
	})

	it("stays on the remote step when the replace is refused", async () => {
		api.replaceRemoteRoot.mockResolvedValue({ ok: false, error: { code: "rootRefused", message: "notDirectory" } })

		const onClose = vi.fn()

		render(
			<AddPairDialog
				replace={REPLACE}
				onClose={onClose}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))

		await screen.findByRole("alert")
		expect(screen.getByRole("button", { name: "Use this directory" })).toBeTruthy()
		expect(onClose).not.toHaveBeenCalled()
		expect(toast.info).not.toHaveBeenCalled()
		expect(forgetLastOpened).not.toHaveBeenCalled()
	})

	it("cancelling the review of a replace discards the new pair once and says the local files are kept", async () => {
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7", plan: null } })
		api.removePair.mockResolvedValue({ ok: true, value: null })

		const onClose = vi.fn()
		const { unmount } = render(
			<AddPairDialog
				replace={REPLACE}
				onClose={onClose}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))
		await screen.findByText(/The old sync pair is already removed/)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Close" }))
			await Promise.resolve()
		})

		expect(onClose).toHaveBeenCalledTimes(1)
		expect(navigate).toHaveBeenCalledWith({ to: "/sync" })

		// The route unmounts the dialog once it closed; the cleanup must not discard or tell it again.
		unmount()
		await act(async () => {
			await Promise.resolve()
		})

		expect(api.removePair).toHaveBeenCalledTimes(1)
		expect(api.removePair).toHaveBeenCalledWith("7")
		expect(toast.info).toHaveBeenCalledTimes(1)
		expect(toast.info).toHaveBeenCalledWith(CANCELLED)
		expect(forgetLastOpened).toHaveBeenCalledWith("sync", "3")
	})

	it("says so once when the Sync section is left during the review of a replace", async () => {
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7", plan: null } })
		api.removePair.mockResolvedValue({ ok: true, value: null })

		const { unmount } = render(
			<AddPairDialog
				replace={REPLACE}
				onClose={vi.fn()}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))
		await screen.findByText(/The old sync pair is already removed/)

		unmount()
		await act(async () => {
			await Promise.resolve()
		})

		expect(api.removePair).toHaveBeenCalledTimes(1)
		expect(toast.info).toHaveBeenCalledTimes(1)
		expect(toast.info).toHaveBeenCalledWith(CANCELLED)
		// Leaving the section goes where the user went.
		expect(navigate).not.toHaveBeenCalled()
	})

	it("says it failed when the new pair of a cancelled replace cannot be removed", async () => {
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7", plan: null } })
		api.removePair.mockRejectedValue(new Error("bridge gone"))

		const onClose = vi.fn()

		render(
			<AddPairDialog
				replace={REPLACE}
				onClose={onClose}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))
		await screen.findByText(/The old sync pair is already removed/)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Close" }))
			await Promise.resolve()
		})

		expect(toast.info).not.toHaveBeenCalled()
		expect(toast.error).toHaveBeenCalledTimes(1)
		expect(toast.error).toHaveBeenCalledWith("Something went wrong with sync.")
		expect(onClose).toHaveBeenCalledTimes(1)
		expect(navigate).toHaveBeenCalledWith({ to: "/sync" })
	})

	it("leaves the old pair's page when the bridge failed after main removed it", async () => {
		api.replaceRemoteRoot.mockRejectedValue(new Error("bridge gone"))
		api.overview.mockResolvedValue({ pairs: [{ id: "8" }] })

		const onClose = vi.fn()

		render(
			<AddPairDialog
				replace={REPLACE}
				onClose={onClose}
			/>
		)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))
			await Promise.resolve()
		})

		expect(onClose).toHaveBeenCalledTimes(1)
		expect(navigate).toHaveBeenCalledWith({ to: "/sync" })
		expect(forgetLastOpened).toHaveBeenCalledWith("sync", "3")
		expect(toast.error).toHaveBeenCalledTimes(1)
	})

	it("stays on the remote step when the bridge failed and the old pair is still there", async () => {
		api.replaceRemoteRoot.mockRejectedValue(new Error("bridge gone"))
		api.overview.mockResolvedValue({ pairs: [{ id: "3" }] })

		const onClose = vi.fn()

		render(
			<AddPairDialog
				replace={REPLACE}
				onClose={onClose}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))

		await screen.findByRole("alert")
		expect(screen.getByRole("button", { name: "Use this directory" })).toBeTruthy()
		expect(onClose).not.toHaveBeenCalled()
		expect(navigate).not.toHaveBeenCalled()
		expect(forgetLastOpened).not.toHaveBeenCalled()
	})

	it("a started replace closes without discarding or the cancel notice", async () => {
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7", plan: null } })
		api.startPair.mockResolvedValue({ ok: true, value: null })

		const onClose = vi.fn()
		const { unmount } = render(
			<AddPairDialog
				replace={REPLACE}
				onClose={onClose}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))
		await screen.findByText(/The old sync pair is already removed/)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Start syncing" }))
			await Promise.resolve()
		})

		expect(onClose).toHaveBeenCalledTimes(1)
		expect(navigate).toHaveBeenCalledWith({ to: "/sync/$pairId", params: { pairId: "7" } })

		unmount()
		await act(async () => {
			await Promise.resolve()
		})

		expect(api.removePair).not.toHaveBeenCalled()
		expect(toast.info).not.toHaveBeenCalled()
		// The old pair went with the replace.
		expect(forgetLastOpened).toHaveBeenCalledWith("sync", "3")
	})

	it("closes and says so when the old pair was removed but the new one was refused", async () => {
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "removed", error: { code: "unknown" } } })

		const onClose = vi.fn()

		render(
			<AddPairDialog
				replace={REPLACE}
				onClose={onClose}
			/>
		)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Use this directory" }))
			await Promise.resolve()
		})

		expect(onClose).toHaveBeenCalledTimes(1)
		expect(toast.error).toHaveBeenCalledTimes(1)
		expect(toast.error.mock.calls[0]?.[0]).toMatch(/^The sync pair was removed but couldn't be added on the new cloud directory: /)
		expect(forgetLastOpened).toHaveBeenCalledWith("sync", "3")
		expect(navigate).toHaveBeenCalledWith({ to: "/sync" })
		expect(toast.info).not.toHaveBeenCalled()
	})
})

describe("Sync layout", () => {
	it("closes the add-pair dialog when the section is left", () => {
		const Layout = (Route as unknown as { options: { component: ComponentType } }).options.component
		const { unmount } = render(<Layout />)

		closeAddPair.mockClear()
		unmount()

		expect(closeAddPair).toHaveBeenCalledTimes(1)
	})
})
