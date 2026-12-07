// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ComponentType, ReactNode } from "react"
import type { DesktopSyncPrepareProgress, DesktopSyncSurvey } from "@filen/shared/desktop"
import "@/lib/i18n"

// A new pair's directory is checked before anything is added: closing the dialog or leaving the Sync section stops the
// check or lets go of it, and the dialog is closed so returning does not reopen it.

const { api, closeAddPair, navigate, toast, forgetLastOpened } = vi.hoisted(() => ({
	api: {
		chooseLocalDirectory: vi.fn(),
		preparePair: vi.fn(),
		cancelPrepare: vi.fn(),
		onPrepareProgress: vi.fn(),
		preparationPage: vi.fn(),
		releasePreparation: vi.fn(),
		confirmPair: vi.fn(),
		replaceRemoteRoot: vi.fn(),
		removePair: vi.fn(),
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

const { AddPairDialog } = await import("@/features/sync/components/addPairDialog")
const { Route } = await import("@/routes/_app/sync")

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

const SURVEY: DesktopSyncSurvey = {
	complete: true,
	remoteUnverified: false,
	directories: 2,
	files: 1,
	bytes: 1024,
	outsideDirectories: 0,
	otherDeviceDirectories: 0,
	loops: 0,
	unreadable: 0,
	collisions: 0,
	invalidNames: 0,
	ignored: 0,
	ruleErrors: 0
}

const CHECKED = { ok: true, value: { preparationId: "p1", survey: SURVEY } }

// The dialog with its form filled in and the check asked for; `answer` answers it.
async function checking() {
	const answers: ((value: unknown) => void)[] = []
	let progress: (progress: DesktopSyncPrepareProgress) => void = () => undefined

	api.chooseLocalDirectory.mockResolvedValue({ status: "ok", id: "token", path: "/Users/a/Projects", name: "Projects", warnings: [] })
	api.preparePair.mockImplementation(
		() =>
			new Promise(resolve => {
				answers.push(resolve)
			})
	)
	api.onPrepareProgress.mockImplementation((callback: typeof progress) => {
		progress = callback

		return () => undefined
	})
	api.cancelPrepare.mockResolvedValue(undefined)
	api.releasePreparation.mockResolvedValue(undefined)

	const onClose = vi.fn()
	const view = render(<AddPairDialog onClose={onClose} />)

	fireEvent.click(screen.getByRole("button", { name: "Choose directory" }))
	await screen.findByText("/Users/a/Projects")
	fireEvent.click(screen.getByRole("button", { name: "Next" }))
	fireEvent.click(screen.getByRole("button", { name: "Next" }))
	fireEvent.click(screen.getByRole("button", { name: "Next" }))
	fireEvent.click(screen.getByRole("button", { name: "Check directory" }))

	const requestId = api.preparePair.mock.calls[0]?.[0] as string

	return {
		...view,
		onClose,
		requestId,
		report: (id: string, entries: number) => {
			act(() => {
				progress({ requestId: id, entries })
			})
		},
		answer: (value: unknown) =>
			act(async () => {
				answers.at(-1)?.(value)
				await Promise.resolve()
			})
	}
}

describe("AddPairDialog", () => {
	it("checks the directory, shows how far it got and what it found, then adds and starts the pair", async () => {
		const { requestId, report, answer, onClose } = await checking()

		expect(api.preparePair).toHaveBeenCalledWith(requestId, {
			localRootId: "token",
			remoteRoot: "remote-uuid",
			mode: "twoWay",
			name: "Projects"
		})

		report("another", 99)
		expect(screen.queryByText("99 items found")).toBeNull()
		report(requestId, 12)
		expect(screen.getByText("12 items found")).toBeTruthy()

		await answer({ ok: true, value: { preparationId: "p1", survey: { ...SURVEY, loops: 1, unreadable: 2 } } })
		expect(screen.getByText(/^2 directories · 1 file · /)).toBeTruthy()
		expect(screen.getByText("2 items can't be read and won't sync")).toBeTruthy()
		expect(screen.getByText("1 link leads back to a parent directory and is skipped")).toBeTruthy()
		expect(screen.queryByText(/ignore rules/)).toBeNull()

		api.confirmPair.mockResolvedValue({ ok: true, value: { pairId: "7", started: true } })
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Start syncing" }))
			await Promise.resolve()
		})

		expect(api.confirmPair).toHaveBeenCalledWith("p1")
		expect(toast.success).toHaveBeenCalledTimes(1)
		expect(onClose).toHaveBeenCalledTimes(1)
		expect(navigate).toHaveBeenCalledWith({ to: "/sync/$pairId", params: { pairId: "7" } })
		expect(api.releasePreparation).not.toHaveBeenCalled()
	})

	it("opens a pair that was added but did not start, and says so", async () => {
		const { answer, onClose } = await checking()

		await answer(CHECKED)
		api.confirmPair.mockResolvedValue({ ok: true, value: { pairId: "7", started: false } })
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Start syncing" }))
			await Promise.resolve()
		})

		expect(toast.error).toHaveBeenCalledTimes(1)
		expect(onClose).toHaveBeenCalledTimes(1)
		expect(navigate).toHaveBeenCalledWith({ to: "/sync/$pairId", params: { pairId: "7" } })
	})

	it("Cancel stops the check and keeps the form; what it still answers is released", async () => {
		const { requestId, answer, onClose } = await checking()

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

		expect(api.cancelPrepare).toHaveBeenCalledExactlyOnceWith(requestId)
		expect(screen.getByDisplayValue("Projects")).toBeTruthy()
		expect(onClose).not.toHaveBeenCalled()

		await answer(CHECKED)
		expect(api.releasePreparation).toHaveBeenCalledExactlyOnceWith("p1")
		expect(screen.queryByRole("button", { name: "Start syncing" })).toBeNull()
	})

	it("closes while the directory is checked, which stops the check", async () => {
		const { requestId, onClose } = await checking()

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Close" }))
			await Promise.resolve()
		})

		expect(api.cancelPrepare).toHaveBeenCalledExactlyOnceWith(requestId)
		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("stops the check when the Sync section is left, and releases what it still answers", async () => {
		const { requestId, answer, unmount } = await checking()

		unmount()
		expect(api.cancelPrepare).toHaveBeenCalledExactlyOnceWith(requestId)

		await answer(CHECKED)
		expect(api.releasePreparation).toHaveBeenCalledExactlyOnceWith("p1")
	})

	it("releases a finished check when the Sync section is left", async () => {
		const { answer, unmount } = await checking()

		await answer(CHECKED)
		unmount()

		expect(api.releasePreparation).toHaveBeenCalledExactlyOnceWith("p1")
		expect(api.cancelPrepare).not.toHaveBeenCalled()
		expect(api.removePair).not.toHaveBeenCalled()
	})

	it("Back releases the check and keeps the form, from where it runs again", async () => {
		const { answer } = await checking()

		await answer(CHECKED)
		fireEvent.click(screen.getByRole("button", { name: "Back" }))
		expect(api.releasePreparation).toHaveBeenCalledExactlyOnceWith("p1")

		fireEvent.click(screen.getByRole("button", { name: "Check directory" }))
		expect(api.preparePair).toHaveBeenCalledTimes(2)
		expect(api.chooseLocalDirectory).toHaveBeenCalledTimes(1)
	})

	it("offers the check again when it expired before the start", async () => {
		const { answer, onClose } = await checking()

		await answer(CHECKED)
		api.confirmPair.mockResolvedValue({ ok: false, error: { code: "preparationExpired" } })
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Start syncing" }))
			await Promise.resolve()
		})

		expect(screen.getByRole("alert").textContent).toBe("Check the directory again before you start syncing.")
		expect(screen.getByRole("button", { name: "Check directory" })).toBeTruthy()
		expect(onClose).not.toHaveBeenCalled()
	})

	it("asks for another directory when the chosen one was replaced or refused", async () => {
		const { answer } = await checking()

		await answer({ ok: false, error: { code: "localRootChanged" } })

		expect(screen.getByRole("alert").textContent).toBe("The directory on this device was replaced. Choose it again.")
		expect(screen.getByRole("button", { name: "Choose directory" })).toBeTruthy()
	})

	it("shows an error about the cloud directory where it is chosen, and nowhere else", async () => {
		const { answer } = await checking()

		await answer({ ok: false, error: { code: "remoteRootInUse" } })

		expect(screen.getByRole("alert").textContent).toBe("Another sync pair already uses this cloud directory.")
		expect(screen.getByText("Directory in the cloud")).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Back" }))
		expect(screen.queryByRole("alert")).toBeNull()
	})

	it("says nothing of a check stopped without an error", async () => {
		const { answer } = await checking()

		await answer({ ok: false, error: { code: "canceled" } })

		expect(screen.queryByRole("alert")).toBeNull()
		expect(screen.getByRole("button", { name: "Check directory" })).toBeTruthy()
	})

	it("lists what a warning is about", async () => {
		const { answer } = await checking()

		api.preparationPage.mockResolvedValue({ ok: true, value: { total: 1, entries: [{ relPath: "link", detail: "/data" }] } })
		await answer({ ok: true, value: { preparationId: "p1", survey: { ...SURVEY, outsideDirectories: 1 } } })
		fireEvent.click(screen.getByRole("button", { name: /1 link leads outside this directory/ }))

		expect(await screen.findByText("→ /data")).toBeTruthy()
		expect(api.preparationPage).toHaveBeenCalledWith("p1", "outsideDirectories", 0, 100)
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
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7" } })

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
		expect(api.preparePair).not.toHaveBeenCalled()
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
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7" } })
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
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7" } })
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
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7" } })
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
		api.replaceRemoteRoot.mockResolvedValue({ ok: true, value: { status: "added", pairId: "7" } })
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
