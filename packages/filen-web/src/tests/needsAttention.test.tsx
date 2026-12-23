// @vitest-environment jsdom

// The transfers screen's Needs attention section (desktop app) and the notification click that opens it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { DesktopNotificationTarget, DesktopOpenAttention } from "@filen/shared/desktop"

const { openInApp, app, navigate, platform, location } = vi.hoisted(() => {
	const done = () => Promise.resolve({ ok: true, value: null })

	return {
		openInApp: {
			uploadTo: vi.fn(done),
			retry: vi.fn(done),
			show: vi.fn(done),
			discard: vi.fn(done),
			onEvents: vi.fn(() => () => undefined)
		},
		app: {
			onOpenNotification: vi.fn<(callback: (target: DesktopNotificationTarget) => void) => () => void>(() => () => undefined),
			onUpdateState: vi.fn(() => () => undefined),
			onUpdateReminder: vi.fn(() => () => undefined)
		},
		navigate: vi.fn(() => Promise.resolve()),
		platform: { current: "darwin" },
		location: { hash: "" }
	}
})

vi.mock("@/lib/desktop", () => ({
	desktopBridge: () => ({
		openInApp,
		app,
		session: { onRevoked: () => () => undefined },
		sync: { onOpenPair: () => () => undefined }
	}),
	isDesktopApp: () => true,
	desktopPlatform: () => platform.current
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock("@/features/transfers/lib/nativeTransfers", () => ({
	startNativeTransfersFeed: () => () => undefined,
	uploadParent: (uuid: string | null) => ({ uuid: uuid ?? "root", ref: { variant: "AnyNormalDir.Root", value: "{}" } })
}))
// The picker: picks the root at once.
vi.mock("@/features/drive/components/moveTargetDialog", () => ({
	MoveTargetDialog: ({
		pickLabels,
		onPick,
		onClose
	}: {
		pickLabels: { title: string }
		onPick: (destination: { uuid: string | null; name: string }) => void
		onClose: () => void
	}) => (
		<button
			type="button"
			onClick={() => {
				onPick({ uuid: null, name: "My drive" })
				onClose()
			}}
		>
			{pickLabels.title}
		</button>
	)
}))
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigate,
	useLocation: ({ select }: { select: (value: { hash: string }) => string }) => select(location)
}))
vi.mock("@/features/desktop/lib/prefs", () => ({ loadDesktopPrefs: () => Promise.resolve() }))
vi.mock("@/features/desktop/lib/mediaTransport", () => ({
	reportAssistantHidden: () => undefined,
	reportMediaTransport: () => undefined,
	reportSmoothTransitions: () => undefined
}))
vi.mock("@/features/shell/lib/performLogout", () => ({ performLogout: vi.fn() }))
vi.mock("@/features/sync/lib/syncStore", () => ({ loadSync: () => undefined }))
vi.mock("@/features/mounts/lib/mountsStore", () => ({ loadMounts: () => undefined }))
vi.mock("@/features/offline/lib/offlineStore", () => ({ loadOffline: () => undefined, onOfflineChanged: () => () => undefined }))
vi.mock("@/features/drive/lib/dragOut", () => ({ installDragOut: () => () => undefined }))

import "@/lib/i18n"
import { NeedsAttention } from "@/features/openInApp/components/needsAttention"
import { useOpenInAppStore } from "@/features/openInApp/lib/openInAppStore"
import { DesktopHost } from "@/features/desktop/components/desktopHost"

function entry(id: string, kind: DesktopOpenAttention["kind"], at: number, copyName: string | null = null): DesktopOpenAttention {
	return { id, kind, name: `${id}.docx`, copyName, at }
}

function row(text: RegExp): HTMLElement {
	const item = screen.getByText(text).closest("li")

	if (item === null) {
		throw new Error("no row")
	}

	return item
}

function element(value: Element | null | undefined): HTMLElement {
	if (!(value instanceof HTMLElement)) {
		throw new Error("no element")
	}

	return value
}

function buttons(text: RegExp): string[] {
	return Array.from(row(text).querySelectorAll("button"), button => button.textContent)
}

const scrollIntoView = vi.fn()

beforeEach(() => {
	vi.clearAllMocks()
	platform.current = "darwin"
	location.hash = ""
	HTMLElement.prototype.scrollIntoView = scrollIntoView
})

afterEach(() => {
	cleanup()
	useOpenInAppStore.setState({ attention: [] })
})

describe("Needs attention", () => {
	it("renders nothing while nothing needs attention", () => {
		const { container } = render(<NeedsAttention />)

		expect(container.innerHTML).toBe("")
	})

	it("offers Upload to Filen, Show, Retry and Discard per kind; Discard confirms", async () => {
		useOpenInAppStore.setState({
			attention: [
				entry("full", "storageFull", 5),
				entry("refused", "refused", 4),
				entry("gone", "fileGone", 3),
				entry("unreadable", "unreadable", 2),
				entry("copy", "editedCopy", 1, "copy (edited copy).docx"),
				entry("version", "savedAsVersion", 0, "version (edited copy).docx"),
				entry("missing", "copyMissing", -1)
			]
		})

		render(<NeedsAttention />)

		expect(screen.getByRole("heading", { name: "Needs attention" })).toBeTruthy()
		expect(buttons(/full\.docx could not be saved: your storage is full/)).toEqual([
			"Upload to Filen…",
			"Show in Finder",
			"Retry",
			"Discard"
		])
		expect(buttons(/refused\.docx could not be saved to Filen/)).toEqual(["Upload to Filen…", "Show in Finder", "Retry", "Discard"])
		expect(buttons(/gone\.docx was removed from Filen/)).toEqual(["Upload to Filen…", "Show in Finder", "Discard"])
		expect(buttons(/unreadable\.docx could not be read in Filen/)).toEqual(["Upload to Filen…", "Show in Finder", "Discard"])
		expect(buttons(/so your changes were saved as copy \(edited copy\)\.docx/)).toEqual(["Show in Finder", "Dismiss"])
		expect(buttons(/A file named version \(edited copy\)\.docx was already there/)).toEqual(["Show in Finder", "Dismiss"])
		expect(buttons(/The copy of missing\.docx on this device can no longer be found/)).toEqual(["Dismiss"])

		// Discard asks first; cancelling deletes nothing.
		fireEvent.click(element(screen.getAllByRole("button", { name: "Discard" })[2]))
		expect(
			screen.getByText(
				"Your edits to gone.docx were not saved to Filen. Discarding deletes them from this device. This cannot be undone."
			)
		).toBeTruthy()
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(openInApp.discard).not.toHaveBeenCalled()

		fireEvent.click(element(screen.getAllByRole("button", { name: "Discard" })[2]))
		await act(async () => {
			fireEvent.click(element(screen.getAllByRole("button", { name: "Discard" }).at(-1)))
			await Promise.resolve()
		})
		expect(openInApp.discard).toHaveBeenCalledExactlyOnceWith("gone")

		// A notice of an edit already saved goes without a confirm.
		await act(async () => {
			fireEvent.click(element(row(/saved as copy/).querySelector("button:last-child")))
			await Promise.resolve()
		})
		expect(openInApp.discard).toHaveBeenLastCalledWith("copy")

		await act(async () => {
			const [, show, retry] = Array.from(row(/full\.docx/).querySelectorAll("button"))

			fireEvent.click(element(retry))
			fireEvent.click(element(show))
			await Promise.resolve()
		})
		expect(openInApp.retry).toHaveBeenCalledExactlyOnceWith("full")
		expect(openInApp.show).toHaveBeenCalledExactlyOnceWith("full")

		// Upload to Filen… picks a directory, then uploads there.
		fireEvent.click(element(row(/gone\.docx/).querySelector("button")))
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Upload “gone.docx” to" }))
			await Promise.resolve()
		})
		expect(openInApp.uploadTo).toHaveBeenCalledExactlyOnceWith("gone", { uuid: "root", ref: expect.anything() as unknown })
	})

	it("a picker or confirm whose entry left the list closes and never reopens on its own", () => {
		useOpenInAppStore.setState({ attention: [entry("gone", "fileGone", 2), entry("full", "storageFull", 1)] })
		render(<NeedsAttention />)

		fireEvent.click(element(row(/gone\.docx/).querySelector("button:last-child")))
		expect(screen.getByRole("alertdialog")).toBeTruthy()

		// A retry moved it out of the list, then it failed again under the same id.
		act(() => {
			useOpenInAppStore.setState({ attention: [entry("full", "storageFull", 1)] })
		})
		expect(screen.queryByRole("alertdialog")).toBeNull()
		act(() => {
			useOpenInAppStore.setState({ attention: [entry("gone", "fileGone", 3), entry("full", "storageFull", 1)] })
		})
		expect(screen.queryByRole("alertdialog")).toBeNull()

		fireEvent.click(element(row(/gone\.docx/).querySelector("button")))
		expect(screen.getByRole("button", { name: "Upload “gone.docx” to" })).toBeTruthy()
		act(() => {
			useOpenInAppStore.setState({ attention: [entry("full", "storageFull", 1)] })
		})
		act(() => {
			useOpenInAppStore.setState({ attention: [entry("gone", "fileGone", 3), entry("full", "storageFull", 1)] })
		})
		expect(screen.queryByRole("button", { name: "Upload “gone.docx” to" })).toBeNull()
		expect(openInApp.uploadTo).not.toHaveBeenCalled()
		expect(openInApp.discard).not.toHaveBeenCalled()
	})

	it("comes into view on #needs-attention once it has entries", () => {
		location.hash = "needs-attention"
		render(<NeedsAttention />)
		expect(scrollIntoView).not.toHaveBeenCalled()

		act(() => {
			useOpenInAppStore.setState({ attention: [entry("gone", "fileGone", 1)] })
		})
		expect(scrollIntoView).toHaveBeenCalledOnce()
		expect(scrollIntoView.mock.contexts[0]).toBe(document.getElementById("needs-attention"))
	})

	it("names the file manager of the platform", () => {
		useOpenInAppStore.setState({ attention: [entry("gone", "fileGone", 1)] })
		platform.current = "win32"
		render(<NeedsAttention />)
		expect(screen.getByRole("button", { name: "Show in Explorer" })).toBeTruthy()
		cleanup()

		platform.current = "linux"
		render(<NeedsAttention />)
		expect(screen.getByRole("button", { name: "Show in Files" })).toBeTruthy()
	})

	it("the notification click opens the transfers screen on Needs attention", () => {
		render(<DesktopHost />)

		const [callback] = app.onOpenNotification.mock.calls.at(-1) ?? []

		callback?.({ kind: "openInAppAttention" })
		expect(navigate).toHaveBeenCalledWith({ to: "/transfers", hash: "needs-attention" })
		// The host also follows main's open copies.
		expect(openInApp.onEvents).toHaveBeenCalledOnce()
	})

	it.each<{ target: DesktopNotificationTarget; opens: unknown }>([
		{ target: { kind: "chat", chat: "c1" }, opens: { to: "/chats/$uuid", params: { uuid: "c1" } } },
		{ target: { kind: "contactRequests" }, opens: { to: "/contacts/$section", params: { section: "requests" } } },
		{ target: { kind: "mounts", role: "drive" }, opens: { to: "/mounts/$role", params: { role: "drive" } } },
		{ target: { kind: "sync" }, opens: { to: "/sync" } }
	])("the click on a $target.kind notification opens its page", ({ target, opens }) => {
		render(<DesktopHost />)

		const [callback] = app.onOpenNotification.mock.calls.at(-1) ?? []

		callback?.(target)
		expect(navigate).toHaveBeenCalledExactlyOnceWith(opens)
	})
})
