// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { mockViewportHeight } from "@/tests/support/viewport"
import { act, render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { onlineManager } from "@tanstack/react-query"
import "@/lib/i18n"
import type { Transfer } from "@/features/transfers/store/useTransfersStore"
import type { DriveItem } from "@/features/drive/lib/item"
import type { DesktopSyncPair } from "@filen/shared/desktop"

// Same mock boundary as transfersControl.test.ts's own: the real sdk client module touches a Vite
// `?worker`, unresolvable/unwanted under this node/jsdom vitest run — TransfersScreen's Cancel-all
// button reaches it transitively through features/transfers/lib/control.ts's cancelTransfer.
const { sdkCancel } = vi.hoisted(() => ({ sdkCancel: vi.fn() }))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { cancelTransfer: sdkCancel, pauseTransfer: vi.fn(), resumeTransfer: vi.fn() }
}))

// The desktop app's rows link to their screen, outside any router here.
vi.mock("@tanstack/react-router", async importOriginal => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	Link: ({ to, children }: { to: string; children?: ReactNode }) => createElement("a", { href: to }, children)
}))

const { useTransfersStore } = await import("@/features/transfers/store/useTransfersStore")
const { useDriveJobsStore } = await import("@/features/transfers/store/useDriveJobsStore")
const { createCopyJob } = await import("@/features/drive/lib/copy.logic")
const { TransfersScreen } = await import("@/features/transfers/screens/transfers")
const { useSyncStore } = await import("@/features/sync/lib/syncStore")
const { useOpenInAppStore } = await import("@/features/openInApp/lib/openInAppStore")
const { registerAllActions } = await import("@/lib/keymap/actions")
const { liveActionIds } = await import("@/lib/keymap/liveActions")

// The screen binds the transfers keys.
registerAllActions()

function transfer(overrides: Partial<Transfer> = {}): Transfer {
	return {
		id: "t1",
		direction: "upload",
		name: "file.txt",
		size: 100,
		bytesTransferred: 0,
		status: "uploading",
		paused: false,
		parentUuid: null,
		startedAt: 0,
		...overrides
	}
}

// The list is 600px tall.
function mockListViewport(): void {
	mockViewportHeight(element => element.classList.contains("overflow-y-auto"), 600)
}

beforeEach(() => {
	vi.clearAllMocks()
	useTransfersStore.setState({ transfers: [], speedSamples: [] })
	useDriveJobsStore.setState({ jobs: {}, cancelPromptId: null })
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

// computeTransfersAggregate/computeTransfersSpeed were already unit-tested as pure functions
// (transfers.test.ts's shouldShowTransfersAggregate describe block), but nothing asserted the JSX
// itself actually renders their output: a refactor that stripped this header block while leaving the
// predicate intact would pass every other persisted test.
describe("TransfersScreen — aggregate readout", () => {
	it("summarizes the active count, live speed and overall percent once at least one transfer is active", () => {
		useTransfersStore.setState({
			transfers: [transfer({ id: "a", status: "uploading", bytesTransferred: 50, size: 100 })],
			speedSamples: [
				{ timestamp: 0, totalBytes: 0 },
				{ timestamp: 1000, totalBytes: 1_000_000 }
			]
		})
		vi.useFakeTimers()
		vi.setSystemTime(1000)

		const { container } = render(createElement(TransfersScreen))
		const header = within(container.querySelector("header") ?? container)

		// 1_000_000 bytes over the 1s window, with its decimal kept, rendered as text rather than just the
		// pure computeTransfersSpeed number.
		// The speed last: the one figure that keeps changing length, with nothing after it to push.
		// Below sm only the percent shows; the count and speed are sm and up.
		expect(header.getByText("50%", { exact: false }).textContent).toBe("1 active · 50% · 976.6 KiB/s")
		expect(Array.from(container.querySelectorAll("header p span"), span => span.className)).toEqual([
			"hidden sm:inline",
			"hidden sm:inline"
		])
	})

	it("names every kind of transfer, archive jobs included, while the list is empty", () => {
		render(createElement(TransfersScreen))

		expect(screen.getByText("Uploads, downloads, copies and archive jobs appear here.")).toBeTruthy()
	})

	it("renders no summary while nothing is active", () => {
		useTransfersStore.setState({ transfers: [transfer({ id: "a", status: "done" })], speedSamples: [] })

		render(createElement(TransfersScreen))

		expect(screen.queryByText(/ active$/)).toBeNull()
	})
})

// Cancel all must be gated behind the confirm dialog, not fire on the header button's own click.
describe("TransfersScreen — Cancel all confirm gate", () => {
	it("opens the confirm dialog on click, without cancelling anything yet", () => {
		useTransfersStore.setState({ transfers: [transfer({ id: "a", status: "uploading" }), transfer({ id: "b", status: "done" })] })

		render(createElement(TransfersScreen))

		fireEvent.click(screen.getByRole("button", { name: "Cancel all" }))

		expect(screen.getByRole("alertdialog", { name: "Cancel all transfers?" })).toBeTruthy()
		expect(sdkCancel).not.toHaveBeenCalled()
	})

	it("cancels every active transfer only once the dialog is confirmed", () => {
		useTransfersStore.setState({
			transfers: [
				transfer({ id: "a", direction: "upload", status: "uploading" }),
				transfer({ id: "b", direction: "download", status: "downloading" }),
				transfer({ id: "c", status: "done" })
			]
		})

		render(createElement(TransfersScreen))

		fireEvent.click(screen.getByRole("button", { name: "Cancel all" }))

		const dialog = screen.getByRole("alertdialog", { name: "Cancel all transfers?" })
		// Base UI's modal AlertDialog hides the rest of the page from the accessibility tree while open
		// (aria-hide-others — same behavior downloads.spec.ts's own e2e cancel test relies on), so this
		// scoped query can't accidentally hit the header's own "Cancel all" trigger button underneath.
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel all" }))

		expect(sdkCancel.mock.calls).toEqual([["a"], ["b"]])
	})

	it("dismissing the dialog (Keep transferring) cancels nothing", () => {
		useTransfersStore.setState({ transfers: [transfer({ id: "a", status: "uploading" })] })

		render(createElement(TransfersScreen))

		fireEvent.click(screen.getByRole("button", { name: "Cancel all" }))
		fireEvent.click(screen.getByRole("button", { name: "Keep transferring" }))

		expect(screen.queryByRole("alertdialog", { name: "Cancel all transfers?" })).toBeNull()
		expect(sdkCancel).not.toHaveBeenCalled()
	})

	it("closes once the last active transfer settles, and stays closed when a new one starts", () => {
		useTransfersStore.setState({ transfers: [transfer({ id: "a", status: "uploading" })] })

		render(createElement(TransfersScreen))

		fireEvent.click(screen.getByRole("button", { name: "Cancel all" }))

		expect(screen.getByRole("alertdialog", { name: "Cancel all transfers?" })).toBeTruthy()

		act(() => {
			useTransfersStore.getState().settle("a", "done")
		})

		expect(screen.queryByRole("alertdialog", { name: "Cancel all transfers?" })).toBeNull()

		act(() => {
			useTransfersStore.setState({
				transfers: [...useTransfersStore.getState().transfers, transfer({ id: "b", status: "uploading" })]
			})
		})

		expect(screen.queryByRole("alertdialog", { name: "Cancel all transfers?" })).toBeNull()
		expect(sdkCancel).not.toHaveBeenCalled()
	})
})

// Its row stays active while the copies it made move to the trash, which can be neither paused nor
// stopped.
describe("TransfersScreen — a copy whose job has ended", () => {
	const destination = { uuid: null, name: "Cloud Drive" }

	function button(name: string): HTMLButtonElement {
		const found = screen.getByRole("button", { name })

		if (!(found instanceof HTMLButtonElement)) {
			throw new Error(`${name} is not a button`)
		}

		return found
	}

	it("counts in Cancel all only the transfers it stops", () => {
		useDriveJobsStore.setState({
			jobs: { c: { ...createCopyJob("c", destination, 1), outcome: { status: "cancelled" }, cancelRequest: "trash" } }
		})
		useTransfersStore.setState({
			transfers: [
				transfer({ id: "a", status: "uploading" }),
				transfer({ id: "c", direction: "copy", status: "copying", paused: true })
			]
		})

		render(createElement(TransfersScreen))

		expect(button("Resume all").disabled).toBe(true)

		fireEvent.click(button("Cancel all"))

		expect(screen.getByText("1 active transfer will stop. This can't be undone.")).toBeTruthy()
	})

	it("disables every bulk action once the job ends, while its row is still active", () => {
		useDriveJobsStore.setState({ jobs: { c: createCopyJob("c", destination, 1) } })
		useTransfersStore.setState({ transfers: [transfer({ id: "c", direction: "copy", status: "copying" })] })

		render(createElement(TransfersScreen))

		expect(button("Pause all").disabled).toBe(false)
		expect(button("Cancel all").disabled).toBe(false)

		act(() => {
			useDriveJobsStore.getState().update("copy", "c", job => ({ ...job, outcome: { status: "cancelled" }, cancelRequest: "trash" }))
		})

		expect(button("Pause all").disabled).toBe(true)
		expect(button("Resume all").disabled).toBe(true)
		expect(button("Cancel all").disabled).toBe(true)
	})
})

// Each kind asks in the job's own prompt, mounted at the root, never in the screen's plain confirm.
describe("TransfersScreen — a drive job row's Cancel", () => {
	it.each([
		["copy", "copying"],
		["compress", "compressing"],
		["extract", "extracting"]
	] as const)("opens the job's prompt for a %s", (direction, status) => {
		mockListViewport()
		useTransfersStore.setState({ transfers: [transfer({ id: "j", name: "job", direction, status })] })

		render(createElement(TransfersScreen))
		fireEvent.click(within(screen.getByRole("listitem", { name: "job" })).getByRole("button", { name: "Cancel" }))

		expect(useDriveJobsStore.getState().cancelPromptId).toBe("j")
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(sdkCancel).not.toHaveBeenCalled()
	})
})

// A dropped directory adds a row per file up front, and every progress tick re-renders the screen.
describe("TransfersScreen — a large batch", () => {
	it("mounts only the rows in view, not one per transfer", () => {
		mockListViewport()
		useTransfersStore.setState({
			transfers: Array.from({ length: 2_000 }, (_, index) =>
				transfer({ id: `t${String(index)}`, name: `file${String(index)}.txt`, startedAt: index })
			)
		})

		const { container } = render(createElement(TransfersScreen))
		const rows = container.querySelectorAll("li")

		expect(rows.length).toBeGreaterThan(0)
		expect(rows.length).toBeLessThan(50)
		expect(screen.getByText("file0.txt")).toBeTruthy()
		expect(screen.getByText("Active")).toBeTruthy()
	})
})

// Rows go by state (active, queued, paused, failed, done), each state in start order; a row that changes state moves at
// once, sliding from where it stood unless the user asked for reduced motion.
describe("TransfersScreen — order by state", () => {
	const ROW_HEIGHT = 58

	function rowNames(container: HTMLElement): string[] {
		return [...container.querySelectorAll("li[aria-label]")].map(row => row.getAttribute("aria-label") ?? "")
	}

	// jsdom lays nothing out: each row stands one row height below the one before it.
	function mockRowOffsets(): void {
		const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop")

		Object.defineProperty(HTMLElement.prototype, "offsetTop", {
			configurable: true,
			get(this: HTMLElement) {
				return [...document.querySelectorAll("[data-order-id]")].indexOf(this) * ROW_HEIGHT
			}
		})
		onTestFinished(() => {
			if (original === undefined) {
				Reflect.deleteProperty(HTMLElement.prototype, "offsetTop")
			} else {
				Object.defineProperty(HTMLElement.prototype, "offsetTop", original)
			}
		})
	}

	function mockAnimate(): ReturnType<typeof vi.fn> {
		const animate = vi.fn()

		Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, writable: true, value: animate })
		onTestFinished(() => {
			Reflect.deleteProperty(HTMLElement.prototype, "animate")
		})

		return animate
	}

	function mockReducedMotion(reduced: boolean): void {
		vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduced && query.includes("reduce") }))
		onTestFinished(() => {
			vi.unstubAllGlobals()
		})
	}

	const ROWS = [
		transfer({ id: "done", name: "done.txt", status: "done", startedAt: 1 }),
		transfer({ id: "moving", name: "moving.txt", status: "uploading", startedAt: 2 }),
		transfer({ id: "paused", name: "paused.txt", status: "uploading", paused: true, startedAt: 3 }),
		transfer({ id: "failed", name: "failed.txt", status: "error", startedAt: 4 }),
		transfer({ id: "waiting", name: "waiting.txt", status: "downloading", waitingForSlot: true, startedAt: 5 }),
		transfer({ id: "second", name: "second.txt", status: "downloading", startedAt: 6 })
	]

	it("lists active, queued, paused, failed then done, each in start order", () => {
		mockListViewport()
		useTransfersStore.setState({ transfers: ROWS })

		const { container } = render(createElement(TransfersScreen))

		expect(rowNames(container)).toEqual(["moving.txt", "second.txt", "waiting.txt", "paused.txt", "failed.txt", "done.txt"])
	})

	it("does not reorder or animate on a progress tick", () => {
		mockListViewport()
		mockRowOffsets()
		mockReducedMotion(false)

		const animate = mockAnimate()

		useTransfersStore.setState({ transfers: ROWS })

		const { container } = render(createElement(TransfersScreen))
		const before = rowNames(container)

		act(() => {
			useTransfersStore.getState().setProgress("moving", 60)
			useTransfersStore.getState().setProgress("second", 30)
		})

		expect(rowNames(container)).toEqual(before)
		expect(animate).not.toHaveBeenCalled()
	})

	it("moves a row that changes state at once, sliding only that row from where it stood", () => {
		mockListViewport()
		mockRowOffsets()
		mockReducedMotion(false)

		const animate = mockAnimate()

		useTransfersStore.setState({ transfers: ROWS })

		const { container } = render(createElement(TransfersScreen))

		act(() => {
			useTransfersStore.getState().setPaused("moving", true)
		})

		expect(rowNames(container)).toEqual(["second.txt", "waiting.txt", "moving.txt", "paused.txt", "failed.txt", "done.txt"])
		expect(animate).toHaveBeenCalledTimes(1)
		expect(animate.mock.contexts[0]).toBe(container.querySelector('li[aria-label="moving.txt"]'))
		// From the top row down to the third: it starts two rows up.
		expect(animate.mock.calls[0]?.[0]).toEqual([{ transform: `translate(0px, ${String(-2 * ROW_HEIGHT)}px)` }, { transform: "none" }])
	})

	it("moves the row without sliding it under reduced motion", () => {
		mockListViewport()
		mockRowOffsets()
		mockReducedMotion(true)

		const animate = mockAnimate()

		useTransfersStore.setState({ transfers: ROWS })

		const { container } = render(createElement(TransfersScreen))

		act(() => {
			useTransfersStore.getState().settle("moving", "done")
		})

		expect(rowNames(container)).toEqual(["second.txt", "waiting.txt", "paused.txt", "failed.txt", "done.txt", "moving.txt"])
		expect(animate).not.toHaveBeenCalled()
	})
})

// Only its identity is read here.
const LANDED = { type: "file", data: { uuid: "f" } } as unknown as DriveItem

// Show in directory reads the item's path from the server.
describe("TransfersScreen — offline", () => {
	afterEach(() => {
		onlineManager.setOnline(true)
	})

	it("transfers.rowShowInDirectory is not offered by the palette while offline, and is again once online", () => {
		mockListViewport()
		useTransfersStore.setState({
			transfers: [transfer({ status: "done", bytesTransferred: 100, item: LANDED })]
		})

		const { container } = render(createElement(TransfersScreen))
		const row = container.querySelector("[data-transfer-id]")

		expect(row).not.toBeNull()
		expect(liveActionIds(row)).toContain("transfers.rowShowInDirectory")

		act(() => {
			onlineManager.setOnline(false)
		})
		expect(liveActionIds(row)).not.toContain("transfers.rowShowInDirectory")
		expect(screen.getByRole("button", { name: "Show in directory" }).getAttribute("aria-disabled")).toBe("true")

		act(() => {
			onlineManager.setOnline(true)
		})
		expect(liveActionIds(row)).toContain("transfers.rowShowInDirectory")
	})
})

// The row keys and arrows act on the focused row only, so its focus has to outlast a commit that moves or unmounts it.
describe("TransfersScreen — a focused row's focus", () => {
	// jsdom scrolls nothing: scrollTo moves scrollTop and tells the list, as a browser would.
	function mockScrolling(): ReturnType<typeof vi.fn> {
		const scrollTo = vi.fn(function (this: HTMLElement, options: ScrollToOptions) {
			this.scrollTop = options.top ?? 0
			fireEvent.scroll(this)
		})
		const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight")

		Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, writable: true, value: scrollTo })
		Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, value: 100_000 })
		onTestFinished(() => {
			Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")

			if (scrollHeight === undefined) {
				Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight")
			} else {
				Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeight)
			}
		})

		return scrollTo
	}

	function renderRows(count: number): { container: HTMLElement; scroller: Element } {
		mockListViewport()
		vi.stubGlobal("matchMedia", () => ({ matches: true }))
		onTestFinished(() => {
			vi.unstubAllGlobals()
		})
		useTransfersStore.setState({
			transfers: Array.from({ length: count }, (_, index) =>
				transfer({ id: `r${String(index)}`, name: `r${String(index)}`, startedAt: index })
			)
		})

		const { container } = render(createElement(TransfersScreen))
		const scroller = container.querySelector(".overflow-y-auto")

		if (scroller === null) {
			throw new Error("no list")
		}

		return { container, scroller }
	}

	function focusRow(id: string): void {
		act(() => {
			document.querySelector<HTMLElement>(`[data-transfer-id="${id}"]`)?.focus()
		})
		expect(focusedId()).toBe(id)
	}

	function focusedId(): string | null {
		return document.activeElement?.getAttribute("data-transfer-id") ?? null
	}

	function press(key: string, code = key): void {
		fireEvent.keyDown(document.activeElement ?? document.body, { key, code })
	}

	function pausedOf(id: string): boolean | undefined {
		return useTransfersStore.getState().transfers.find(row => row.id === id)?.paused
	}

	it.each(["done", "error"] as const)("follows a row that settles to %s, without scrolling, and its keys go on working", status => {
		renderRows(3)

		const focus = vi.spyOn(HTMLElement.prototype, "focus")

		onTestFinished(() => {
			focus.mockRestore()
		})
		focusRow("r0")
		focus.mockClear()

		act(() => {
			useTransfersStore.getState().settle("r0", status)
		})

		expect(focusedId()).toBe("r0")
		expect(focus.mock.calls).toEqual([[{ preventScroll: true }]])

		press("ArrowUp")

		expect(focusedId()).toBe("r2")
	})

	it("follows the only row, whose place in the list stays the same", () => {
		renderRows(1)
		focusRow("r0")

		act(() => {
			useTransfersStore.getState().settle("r0", "done")
		})

		expect(focusedId()).toBe("r0")
	})

	it("goes to the row now in its place once the row leaves the list", () => {
		renderRows(3)
		focusRow("r1")

		act(() => {
			useTransfersStore.getState().remove("r1")
		})

		expect(focusedId()).toBe("r2")

		act(() => {
			useTransfersStore.getState().remove("r2")
		})

		expect(focusedId()).toBe("r0")
	})

	it("scrolls to a row its own pause key moved out of view, so the key resumes it", () => {
		const { container } = renderRows(100)
		const scrollTo = mockScrolling()

		focusRow("r0")
		press(" ", "Space")

		expect(pausedOf("r0")).toBe(true)
		expect(container.querySelector('[data-transfer-id="r1"]')).toBeNull()
		expect(scrollTo).toHaveBeenCalled()
		expect(focusedId()).toBe("r0")

		press(" ", "Space")

		expect(pausedOf("r0")).toBe(false)
		expect(focusedId()).toBe("r0")
	})

	// A pair's running transfers stand above the paused group, and are none of the page's own rows.
	it("follows its own pause key past the desktop app's sync rows, among which its place is the same", () => {
		const pair: DesktopSyncPair = {
			id: "p",
			name: "Documents",
			localRoot: "/Users/a/Documents",
			remoteRoot: "uuid-p",
			mode: "twoWay",
			paused: false,
			phase: "syncing",
			progress: null,
			transfers: Array.from({ length: 30 }, (_, index) => ({
				relPath: `s${String(index)}`,
				direction: "upload",
				bytes: 1,
				total: 2
			})),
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

		useSyncStore.setState({ overview: { host: { state: "running" }, pairs: [pair], importNote: null } })
		onTestFinished(() => {
			useSyncStore.setState({ overview: null })
		})
		renderRows(1)

		const scrollTo = mockScrolling()

		focusRow("r0")
		press(" ", "Space")

		expect(pausedOf("r0")).toBe(true)
		expect(scrollTo).toHaveBeenCalled()
		expect(focusedId()).toBe("r0")

		press(" ", "Space")

		expect(pausedOf("r0")).toBe(false)
	})

	it("keeps the view where it is when the row settles out of it, and focuses the row now in its place", () => {
		renderRows(100)

		const scrollTo = mockScrolling()

		focusRow("r0")
		act(() => {
			useTransfersStore.getState().settle("r0", "done")
		})

		expect(focusedId()).toBe("r1")
		expect(scrollTo).not.toHaveBeenCalled()
	})

	it("does not pull the view back to a row scrolled out of it, then or when that row settles", () => {
		const { scroller } = renderRows(100)
		const scrollTo = mockScrolling()

		focusRow("r0")
		act(() => {
			scroller.scrollTop = 3_000
			fireEvent.scroll(scroller)
		})

		expect(document.activeElement).toBe(document.body)

		act(() => {
			useTransfersStore.getState().settle("r0", "done")
		})
		act(() => {
			scroller.scrollTop = 5_500
			fireEvent.scroll(scroller)
		})

		expect(document.querySelector('[data-transfer-id="r0"]')).not.toBeNull()
		expect(document.activeElement).toBe(document.body)
		expect(scrollTo).not.toHaveBeenCalled()
	})

	// The prompt takes the focus, and remembers its own button rather than the row.
	async function answerCancel(answer: "Cancel" | "Keep transferring", title = "Cancel transfer?"): Promise<void> {
		const dialog = await screen.findByRole("alertdialog", { name: title })

		await waitFor(() => {
			expect(dialog.contains(document.activeElement)).toBe(true)
		})
		fireEvent.click(within(dialog).getByRole("button", { name: answer }))
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
	}

	it.each(["Delete", "Backspace"])("comes back to the row once the prompt %s opened is dismissed", async key => {
		renderRows(3)
		focusRow("r1")
		press(key)
		await answerCancel("Keep transferring")

		await waitFor(() => {
			expect(focusedId()).toBe("r1")
		})
		expect(sdkCancel).not.toHaveBeenCalled()
	})

	it("goes to the next row when the row's own key cancels it, removed before the prompt closed", async () => {
		sdkCancel.mockImplementationOnce((id: string) => {
			useTransfersStore.getState().remove(id)
		})
		renderRows(3)
		focusRow("r1")
		press("Delete")
		await answerCancel("Cancel")

		await waitFor(() => {
			expect(focusedId()).toBe("r2")
		})

		press("ArrowUp")

		expect(focusedId()).toBe("r0")
	})

	it("goes to the next row when the row's own key cancels it, removed after the prompt closed", async () => {
		renderRows(3)
		focusRow("r1")
		press("Delete")
		await answerCancel("Cancel")

		await waitFor(() => {
			expect(focusedId()).toBe("r1")
		})

		act(() => {
			useTransfersStore.getState().remove("r1")
		})

		expect(focusedId()).toBe("r2")
	})

	// A mounted row that moves keeps its focus, so no focus event tells the list its new place.
	it("goes to the row in the cancelled row's place after its own pause key moved it", async () => {
		sdkCancel.mockImplementationOnce((id: string) => {
			useTransfersStore.getState().remove(id)
		})
		renderRows(6)
		mockScrolling()
		focusRow("r0")
		press(" ", "Space")

		expect(focusedId()).toBe("r0")

		press("Delete")
		await answerCancel("Cancel")

		await waitFor(() => {
			expect(focusedId()).toBe("r5")
		})
	})

	it("goes to the row in the cancelled row's place after rows above it settled behind the prompt", async () => {
		sdkCancel.mockImplementationOnce((id: string) => {
			useTransfersStore.getState().remove(id)
		})
		renderRows(6)
		focusRow("r2")
		press("Delete")
		await screen.findByRole("alertdialog", { name: "Cancel transfer?" })
		act(() => {
			useTransfersStore.getState().settle("r0", "done")
			useTransfersStore.getState().settle("r1", "done")
		})
		await answerCancel("Cancel")

		await waitFor(() => {
			expect(focusedId()).toBe("r3")
		})
	})

	it("does not go to a row when the prompt was opened by a row's button", async () => {
		renderRows(3)

		const button = within(screen.getByRole("listitem", { name: "r1" })).getByRole("button", { name: "Cancel" })

		act(() => {
			button.focus()
		})
		fireEvent.click(button)
		await answerCancel("Cancel")
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		expect(focusedId()).toBeNull()
	})

	it("comes back to the row once the Cancel all prompt its key opened is dismissed", async () => {
		renderRows(3)
		focusRow("r1")
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Backspace", code: "Backspace", ctrlKey: true, shiftKey: true })
		await answerCancel("Keep transferring", "Cancel all transfers?")

		await waitFor(() => {
			expect(focusedId()).toBe("r1")
		})
	})

	// The job's own prompt, at the root, reads it.
	it("tells a drive job's prompt whether the row's own key opened it", () => {
		mockListViewport()
		useTransfersStore.setState({ transfers: [transfer({ id: "j", name: "job", direction: "copy", status: "copying" })] })
		render(createElement(TransfersScreen))
		focusRow("j")
		press("Delete")

		expect(useDriveJobsStore.getState()).toMatchObject({ cancelPromptId: "j", cancelPromptFromRow: true })

		const button = within(screen.getByRole("listitem", { name: "job" })).getByRole("button", { name: "Cancel" })

		act(() => {
			button.focus()
		})
		fireEvent.click(button)

		expect(useDriveJobsStore.getState()).toMatchObject({ cancelPromptId: "j", cancelPromptFromRow: false })
	})

	it("is never taken back from another control", () => {
		renderRows(3)
		focusRow("r0")

		const pauseAll = screen.getByRole("button", { name: "Pause all" })

		act(() => {
			pauseAll.focus()
		})
		act(() => {
			useTransfersStore.getState().settle("r0", "done")
		})

		expect(document.activeElement).toBe(pauseAll)
	})

	it("is not taken back after a click on empty space", () => {
		renderRows(3)
		focusRow("r0")
		// The browser's own answer to such a click.
		act(() => {
			if (document.activeElement instanceof HTMLElement) {
				document.activeElement.blur()
			}
		})
		act(() => {
			useTransfersStore.getState().setProgress("r1", 50)
		})
		act(() => {
			useTransfersStore.getState().settle("r0", "done")
		})

		expect(document.activeElement).toBe(document.body)
	})

	// The window losing focus blurs the row, which stays the document's active element.
	it("follows a row that settles while the window is in the background", () => {
		renderRows(3)
		focusRow("r0")

		const row = document.activeElement ?? document.body

		fireEvent.blur(row)
		fireEvent.focusOut(row)
		act(() => {
			useTransfersStore.getState().settle("r0", "done")
		})

		expect(focusedId()).toBe("r0")
	})

	// A browser holds back the focus event of an element focused while its window is not.
	it("goes on following it through every later move in the background", () => {
		renderRows(3)
		focusRow("r0")

		const row = document.activeElement ?? document.body
		const holdBack = (event: Event): void => {
			event.stopImmediatePropagation()
		}

		fireEvent.blur(row)
		fireEvent.focusOut(row)
		window.addEventListener("focusin", holdBack, true)
		onTestFinished(() => {
			window.removeEventListener("focusin", holdBack, true)
		})
		act(() => {
			useTransfersStore.getState().settle("r0", "error")
		})
		expect(focusedId()).toBe("r0")

		act(() => {
			useTransfersStore.getState().remove("r0")
		})

		expect(focusedId()).toMatch(/^r[12]$/)
	})
})

describe("TransfersScreen — Needs attention", () => {
	it("a browser never shows it", () => {
		useOpenInAppStore.setState({ attention: [{ id: "a", kind: "fileGone", name: "a.docx", copyName: null, at: 1 }] })
		onTestFinished(() => {
			useOpenInAppStore.setState({ attention: [] })
		})

		render(createElement(TransfersScreen))

		expect(screen.queryByText("Needs attention")).toBeNull()
		expect(screen.queryByText(/a\.docx/)).toBeNull()
	})
})
