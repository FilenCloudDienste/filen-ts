// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { createElement, StrictMode } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { toast } from "sonner"
import type { DirPublicInfo, DirPublicLink } from "@filen/sdk-rs"
import type { AnonDownloadOutcome } from "@/features/publicLinks/lib/download"
import "@/lib/i18n"
import { mockViewportHeight } from "@/tests/support/viewport"

// A failed or oversized "Download all" says so instead of quietly resetting the button.

const { startAnonDirZipDownload, desktop } = vi.hoisted(() => ({
	startAnonDirZipDownload: vi.fn<() => Promise<AnonDownloadOutcome>>(),
	desktop: { platform: undefined as "darwin" | undefined }
}))

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => undefined, desktopPlatform: () => desktop.platform }))

vi.mock("@/features/publicLinks/lib/download", () => ({ startAnonDirZipDownload }))
vi.mock("@/features/publicLinks/queries/publicLink", () => ({
	useLinkSaveable: () => false,
	usePublicDirListing: () => ({ status: "success", data: LISTING, refetch: vi.fn() }),
	usePublicDirSize: () => ({ data: undefined }),
	usePublicVisitorSignedIn: () => ({ data: false }),
	usePublicViewModeQuery: () => ({ data: "list", refetch: () => Promise.resolve() })
}))
vi.mock("@/features/publicLinks/components/fileHero", () => ({ FileHero: () => null }))
vi.mock("@/features/publicLinks/components/saveToDrive", () => ({ SaveToDriveButton: () => null }))

import { DirectoryBrowser } from "@/features/publicLinks/components/directoryBrowser"
import { registerAllActions } from "@/lib/keymap/actions"

// The browser binds the shared link's keys.
registerAllActions()

const ROOT_UUID = "d1000000-0000-0000-0000-000000000000"
const LISTING = {
	dirs: [
		{
			inner: {
				uuid: "d2000000-0000-0000-0000-000000000000",
				parent: ROOT_UUID,
				color: "default",
				timestamp: 0n,
				favorited: false,
				meta: { type: "decoded", data: { name: "Sub" } }
			}
		}
	],
	files: []
}
const INFO = { root: { inner: { uuid: ROOT_UUID, meta: { type: "decoded", data: { name: "Photos" } } } } } as unknown as DirPublicInfo
const LINK = { enableDownload: true, linkKey: "key", password: undefined } as unknown as DirPublicLink
const TOO_LARGE = "This directory is too large to download here. Use a Chromium-based browser or the Filen desktop app."

async function downloadAll(outcome: AnonDownloadOutcome): Promise<void> {
	startAnonDirZipDownload.mockResolvedValueOnce(outcome)
	render(createElement(DirectoryBrowser, { info: INFO, link: LINK }))

	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Download all" }))
		await Promise.resolve()
	})
}

beforeEach(() => {
	// The listing is virtualized: its listbox needs a height for any row to render.
	mockViewportHeight(element => element.getAttribute("role") === "listbox", 800)
	startAnonDirZipDownload.mockReset()
	desktop.platform = undefined
})

afterEach(() => {
	cleanup()
})

describe("DirectoryBrowser — Download all", () => {
	it("explains a zip that outgrew what this browser can hold", async () => {
		await downloadAll({ status: "too-large" })

		expect(screen.getByText(TOO_LARGE)).toBeDefined()
		expect(screen.getByRole("button", { name: "Download all" })).toBeDefined()
	})

	it("gives no advice to switch to another browser or the desktop app inside the desktop app", async () => {
		desktop.platform = "darwin"
		await downloadAll({ status: "too-large" })

		expect(screen.getByText("This directory is too large to download here.")).toBeDefined()
	})

	it("shows a failed zip with the error's own label", async () => {
		await downloadAll({ status: "error", dto: { species: "plain", label: "Connection reset", message: "Connection reset" } })

		expect(screen.getByText("The download failed. Connection reset")).toBeDefined()
	})

	it("says nothing after a cancelled or finished zip", async () => {
		await downloadAll({ status: "cancelled" })

		expect(screen.queryByText(TOO_LARGE)).toBeNull()
		expect(screen.queryByText(/^The download failed/)).toBeNull()
	})

	it.each<[string, AnonDownloadOutcome, RegExp]>([
		["too-large", { status: "too-large" }, /too large to download/],
		[
			"failed",
			{ status: "error", dto: { species: "plain", label: "Connection reset", message: "Connection reset" } },
			/^The download failed/
		]
	])("keeps a %s outcome off a subdirectory opened while the zip ran", async (_name, outcome, notice) => {
		let finish!: (outcome: AnonDownloadOutcome) => void

		startAnonDirZipDownload.mockReturnValueOnce(
			new Promise(resolve => {
				finish = resolve
			})
		)
		render(createElement(DirectoryBrowser, { info: INFO, link: LINK }))
		fireEvent.click(screen.getByRole("button", { name: "Download all" }))
		fireEvent.doubleClick(screen.getByText("Sub"))

		await act(async () => {
			finish(outcome)
			await Promise.resolve()
		})

		expect(screen.getByRole("heading", { name: "Sub" })).toBeDefined()
		expect(screen.queryByText(notice)).toBeNull()
	})
})

describe("DirectoryBrowser — a zip that ends after its level was left", () => {
	const FAILED: AnonDownloadOutcome = {
		status: "error",
		dto: { species: "plain", label: "Connection reset", message: "Connection reset" }
	}
	let toastError: MockInstance<typeof toast.error>

	function startZip(): { finish: (outcome: AnonDownloadOutcome) => Promise<void>; unmount: () => void } {
		let resolveZip!: (outcome: AnonDownloadOutcome) => void

		startAnonDirZipDownload.mockReturnValueOnce(
			new Promise(resolve => {
				resolveZip = resolve
			})
		)

		const { unmount } = render(createElement(StrictMode, null, createElement(DirectoryBrowser, { info: INFO, link: LINK })))

		fireEvent.click(screen.getByRole("button", { name: "Download all" }))

		return {
			finish: outcome =>
				act(async () => {
					resolveZip(outcome)
					await Promise.resolve()
				}),
			unmount
		}
	}

	beforeEach(() => {
		toastError = vi.spyOn(toast, "error")
	})

	it.each<[string, AnonDownloadOutcome, string]>([
		["too-large", { status: "too-large" }, TOO_LARGE],
		["failed", FAILED, "Connection reset"]
	])("toasts a %s outcome with the directory's name, once", async (_name, outcome, description) => {
		const zip = startZip()

		fireEvent.doubleClick(screen.getByText("Sub"))
		await zip.finish(outcome)

		expect(toastError).toHaveBeenCalledExactlyOnceWith("Couldn't download Photos", { description })

		fireEvent.click(screen.getByRole("button", { name: "Photos" }))

		expect(screen.getByRole("button", { name: "Download all" }).hasAttribute("disabled")).toBe(false)
		expect(screen.queryByRole("alert")).toBeNull()
		expect(toastError).toHaveBeenCalledTimes(1)
	})

	it("shows the notice alone where the visitor is still, or again, on the level", async () => {
		const zip = startZip()

		fireEvent.doubleClick(screen.getByText("Sub"))
		fireEvent.click(screen.getByRole("button", { name: "Photos" }))
		await zip.finish(FAILED)

		expect(screen.getByRole("alert").textContent).toBe("The download failed. Connection reset")
		expect(toastError).not.toHaveBeenCalled()
	})

	it("toasts a failure after the page was left", async () => {
		const zip = startZip()

		zip.unmount()
		await zip.finish(FAILED)

		expect(toastError).toHaveBeenCalledExactlyOnceWith("Couldn't download Photos", { description: "Connection reset" })
	})

	it.each<AnonDownloadOutcome>([{ status: "cancelled" }, { status: "success" }])("says nothing of a $status zip", async outcome => {
		const zip = startZip()

		fireEvent.doubleClick(screen.getByText("Sub"))
		await zip.finish(outcome)

		expect(toastError).not.toHaveBeenCalled()
	})
})
