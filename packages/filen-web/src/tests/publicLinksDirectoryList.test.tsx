// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"
import type { DirPublicInfo, DirPublicLink, File as SdkFile, LinkedDir } from "@filen/sdk-rs"
import type { AnonDownloadOutcome } from "@/features/publicLinks/lib/download"
import type { SaveToDriveDialogProps } from "@/features/publicLinks/components/saveToDrive"
import { mockViewportHeight } from "@/tests/support/viewport"
import { withCode } from "@/tests/support/keys"
import "@/lib/i18n"

// The directory link's list: drive's selection model over the level on screen, its selection bar, and the
// per-row menus.

const { startAnonDirZipDownload, startAnonFileDownload, startAnonItemsZipDownload, saveable, dialog, subLevelError } = vi.hoisted(() => ({
	startAnonDirZipDownload: vi.fn<() => Promise<AnonDownloadOutcome>>(),
	startAnonFileDownload: vi.fn<() => Promise<AnonDownloadOutcome>>(),
	startAnonItemsZipDownload: vi.fn<() => Promise<AnonDownloadOutcome>>(),
	saveable: { current: false },
	dialog: { current: null as SaveToDriveDialogProps | null },
	// A subdirectory's listing failure, when a test sets one; the top level always lists.
	subLevelError: { current: null as Error | null }
}))

vi.mock("@/features/publicLinks/lib/download", () => ({ startAnonDirZipDownload, startAnonFileDownload, startAnonItemsZipDownload }))
// Counted: the listing is narrowed and sorted once, not per render.
vi.mock("@/features/publicLinks/lib/browse.logic", async () => {
	const actual = await vi.importActual<typeof import("@/features/publicLinks/lib/browse.logic")>(
		"@/features/publicLinks/lib/browse.logic"
	)

	return { ...actual, sortEntries: vi.fn(actual.sortEntries) }
})
// A search's results: c.txt, in the level itself.
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		searchLinkedOpen: () => Promise.resolve(),
		searchLinkedRange: () => Promise.resolve({ total: 1, hits: [{ item: C_TXT, trail: [] }] }),
		searchLinkedClose: () => Promise.resolve()
	}
}))
vi.mock("@/features/publicLinks/queries/publicLink", () => ({
	useLinkSaveable: () => saveable.current,
	usePublicDirListing: ({ levelUuid }: { levelUuid: string | null }) =>
		subLevelError.current !== null && levelUuid !== INFO.root.inner.uuid
			? { status: "error", data: undefined, error: subLevelError.current, refetch: vi.fn() }
			: { status: "success", data: LISTING, refetch: vi.fn() },
	usePublicDirSize: () => ({ data: { files: 3n, dirs: 1n, size: 7168n } }),
	usePublicVisitorSignedIn: () => ({ data: false }),
	usePublicViewModeQuery: () => ({ data: "list", refetch: () => Promise.resolve() })
}))
vi.mock("@/features/publicLinks/components/fileHero", () => ({
	FileHero: ({ onBack }: { onBack: () => void }) => createElement("button", { type: "button", onClick: onBack }, "file hero")
}))
vi.mock("@/features/publicLinks/components/saveToDrive", () => ({
	SaveToDriveButton: () => null,
	SaveToDriveDialog: (props: SaveToDriveDialogProps) => {
		dialog.current = props

		return null
	}
}))

import { DirectoryBrowser } from "@/features/publicLinks/components/directoryBrowser"
import { sortEntries } from "@/features/publicLinks/lib/browse.logic"
import { registerAllActions } from "@/lib/keymap/actions"

registerAllActions()

const ROOT_UUID = "d1000000-0000-0000-0000-000000000000"

function makeFile(uuid: `${string}-${string}-${string}-${string}`, name: string, size: bigint): SdkFile {
	return {
		uuid,
		stableUUID: undefined,
		meta: { type: "decoded", data: { name, mime: "text/plain", size, key: "k", version: 2, modified: 1n } },
		parent: ROOT_UUID,
		size,
		favorited: false,
		region: "",
		bucket: "",
		timestamp: 1n,
		chunks: 1n,
		canMakeThumbnail: false
	}
}

const SUB: LinkedDir = {
	inner: {
		uuid: "d2000000-0000-0000-0000-000000000000",
		parent: ROOT_UUID,
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name: "Sub" } }
	},
	linkedTag: true
}
const A_TXT = makeFile("f1000000-0000-0000-0000-000000000000", "a.txt", 1024n)
const B_TXT = makeFile("f2000000-0000-0000-0000-000000000000", "b.txt", 2048n)
const C_TXT = makeFile("f3000000-0000-0000-0000-000000000000", "c.txt", 4096n)
const LISTING = { dirs: [SUB], files: [A_TXT, B_TXT, C_TXT] }
const INFO = { root: { inner: { uuid: ROOT_UUID, meta: { type: "decoded", data: { name: "Photos" } } } } } as unknown as DirPublicInfo
const LINK = { enableDownload: true, linkKey: "key", password: undefined } as unknown as DirPublicLink

function renderBrowser(link: DirPublicLink = LINK): void {
	render(createElement(DirectoryBrowser, { info: INFO, link }))
}

function barButton(name: string): HTMLElement | null {
	return within(screen.getByRole("toolbar", { name: "Selection actions" })).queryByRole("button", { name })
}

function option(name: string): HTMLElement {
	return screen.getByRole("option", { name: new RegExp(`^${name}`) })
}

// A key on a focused row, as a click leaves it in a browser: the listbox's scoped actions act only on focus inside it.
function press(element: HTMLElement, init: { key: string; shiftKey?: boolean }): void {
	element.focus()
	fireEvent.keyDown(element, withCode(init))
}

// The row's name cell, ahead of its size and date.
function rowName(element: HTMLElement): string {
	return element.querySelector(".flex-1")?.textContent ?? ""
}

function selectedNames(): string[] {
	return screen
		.getAllByRole("option")
		.filter(element => element.getAttribute("aria-selected") === "true")
		.map(rowName)
}

beforeEach(() => {
	vi.clearAllMocks()
	mockViewportHeight(element => element.getAttribute("role") === "listbox", 800)
	saveable.current = false
	dialog.current = null
	subLevelError.current = null
})

afterEach(() => {
	cleanup()
})

describe("DirectoryBrowser — the list", () => {
	it("lists the level directories first, with the select-all box and sortable columns over it", () => {
		renderBrowser()

		expect(screen.getAllByRole("option").map(rowName)).toEqual(["Sub", "a.txt", "b.txt", "c.txt"])
		expect(screen.getByRole("checkbox", { name: "Select all" }).getAttribute("aria-checked")).toBe("false")
		expect(screen.getByRole("button", { name: /^Name/ })).toBeDefined()
	})

	// jsdom lays nothing out: the classes are the contract. The list fills the page's main and scrolls its rows, but
	// never below its floor, past which the page (no min-h-0 above the list) grows and main scrolls instead.
	it("keeps the list a floor where the page is short, its rows out of the page's height", () => {
		renderBrowser()
		fireEvent.click(option("a.txt"), { detail: 1 })

		const listbox = screen.getByRole("listbox")
		const frame = listbox.parentElement
		const page = frame?.parentElement

		expect(listbox.className.split(" ")).toEqual(expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]))
		expect(frame?.className.split(" ")).toEqual(expect.arrayContaining(["min-h-60", "flex-1", "contain-size", "overflow-hidden"]))
		expect(page?.className.split(" ")).toContain("flex-1")
		expect(page?.className.split(" ")).not.toContain("min-h-0")
	})

	// The bar floats over the card's bottom centre, as drive's does: the list keeps its size, and only the bar takes
	// pointer events over it.
	it("floats the selection bar over the list's card, out of the page's flow", async () => {
		renderBrowser()

		const frame = screen.getByRole("listbox").parentElement

		fireEvent.click(option("a.txt"), { detail: 1 })

		const bar = screen.getByRole("toolbar", { name: "Selection actions" })
		const barFrame = bar.parentElement

		expect(barFrame?.parentElement).toBe(frame)
		expect(frame?.className.split(" ")).toContain("relative")
		expect(barFrame?.className.split(" ")).toEqual(expect.arrayContaining(["absolute", "bottom-0", "pointer-events-none"]))
		expect(screen.getByRole("listbox").parentElement).toBe(frame)
		// Once the click that brought it up can no longer become a double-click.
		await waitFor(() => {
			expect(bar.className.split(" ")).toContain("pointer-events-auto")
		})
	})

	it("pads the list's end by the floating bar's height while it shows, observing it only then", () => {
		const observed = new Map<Element, ResizeObserverCallback>()

		vi.stubGlobal(
			"ResizeObserver",
			class {
				private readonly callback: ResizeObserverCallback

				public constructor(callback: ResizeObserverCallback) {
					this.callback = callback
				}

				public observe(element: Element): void {
					observed.set(element, this.callback)
				}

				public unobserve(): void {
					// Nothing to stop.
				}

				public disconnect(): void {
					// Nothing to stop.
				}
			}
		)
		renderBrowser()

		const rows = (): HTMLElement | null => screen.getByRole("listbox").querySelector<HTMLElement>(":scope > [role=presentation]")

		expect(rows()?.style.height).toBe("160px")
		// With nothing selected, only the list is watched.
		expect([...observed.keys()]).toEqual([screen.getByRole("listbox")])

		fireEvent.click(option("a.txt"), { detail: 1 })

		const barFrame = screen.getByRole("toolbar", { name: "Selection actions" }).parentElement

		if (barFrame === null) {
			throw new Error("no bar frame")
		}

		act(() => {
			observed.get(barFrame)?.(
				[{ target: barFrame, borderBoxSize: [{ blockSize: 72, inlineSize: 600 }] } as unknown as ResizeObserverEntry],
				{} as ResizeObserver
			)
		})

		expect(rows()?.style.height).toBe("240px")

		fireEvent.click(screen.getByRole("button", { name: "Clear selection" }))

		expect(rows()?.style.height).toBe("160px")
	})

	it("keeps the selection on a click on the title or its summary", () => {
		renderBrowser()
		fireEvent.click(option("a.txt"), { detail: 1 })

		const plainClick = (target: Element): void => {
			act(() => {
				target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }))
				target.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, detail: 1 }))
			})
		}

		plainClick(screen.getByRole("heading", { name: "Photos" }))
		plainClick(screen.getByText("4 items · 7 KiB"))
		expect(selectedNames()).toEqual(["a.txt"])

		// Empty space in the list's card still clears it.
		plainClick(screen.getByRole("listbox").parentElement ?? document.body)
		expect(selectedNames()).toEqual([])
	})

	it("selects on a click, toggles with Ctrl and extends with Shift", () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })
		expect(selectedNames()).toEqual(["a.txt"])

		fireEvent.click(option("c.txt"), { detail: 1, ctrlKey: true })
		expect(selectedNames()).toEqual(["a.txt", "c.txt"])

		fireEvent.click(option("Sub"), { detail: 1, shiftKey: true })
		expect(selectedNames()).toEqual(["Sub", "a.txt", "b.txt", "c.txt"])
	})

	it("sorts the listing for a sort alone, never again for a selection or a download", async () => {
		startAnonFileDownload.mockResolvedValueOnce({ status: "too-large" })
		renderBrowser()

		expect(sortEntries).toHaveBeenCalledTimes(1)

		fireEvent.click(option("a.txt"), { detail: 1 })
		await act(async () => {
			fireEvent.click(barButton("Download") ?? document.body)
			await Promise.resolve()
		})
		fireEvent.click(option("b.txt"), { detail: 1, ctrlKey: true })

		expect(selectedNames()).toEqual(["a.txt", "b.txt"])
		expect(sortEntries).toHaveBeenCalledTimes(1)

		fireEvent.click(screen.getByRole("button", { name: /^Name/ }))

		expect(sortEntries).toHaveBeenCalledTimes(2)
	})

	it("deselects the sole selected row on a second plain click", () => {
		renderBrowser()

		fireEvent.click(option("b.txt"), { detail: 1 })
		fireEvent.click(option("b.txt"), { detail: 1 })

		expect(selectedNames()).toEqual([])
	})

	it("toggles a row from its own box without touching the rest", () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })
		const box = option("c.txt").querySelector("[aria-hidden]")

		if (box === null) {
			throw new Error("c.txt has no selection box")
		}

		fireEvent.click(box)

		expect(selectedNames()).toEqual(["a.txt", "c.txt"])
	})

	it("shows the selected files' count and size, and the plain count once a directory is among them", () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })
		fireEvent.click(option("b.txt"), { detail: 1, ctrlKey: true })
		expect(screen.getByText("2 selected · 3 KiB")).toBeDefined()

		fireEvent.click(option("Sub"), { detail: 1, ctrlKey: true })
		expect(screen.getByText("3 selected")).toBeDefined()
	})

	it("selects everything from the header box, then nothing", () => {
		renderBrowser()

		const box = screen.getByRole("checkbox", { name: "Select all" })

		fireEvent.click(box)
		expect(selectedNames()).toHaveLength(4)
		expect(box.getAttribute("aria-checked")).toBe("true")

		fireEvent.click(option("a.txt"), { detail: 1, ctrlKey: true })
		expect(box.getAttribute("aria-checked")).toBe("mixed")

		fireEvent.click(box)
		fireEvent.click(box)
		expect(selectedNames()).toEqual([])
		expect(screen.queryByRole("toolbar", { name: "Selection actions" })).toBeNull()
	})

	it("clears the selection from the bar and with Escape", () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })
		fireEvent.click(screen.getByRole("button", { name: "Clear selection" }))
		expect(selectedNames()).toEqual([])

		fireEvent.click(option("a.txt"), { detail: 1 })
		press(option("a.txt"), { key: "Escape" })
		expect(selectedNames()).toEqual([])
	})

	it("drops the selection when the query changes and lists the search's matches", async () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })
		fireEvent.change(screen.getByRole("searchbox", { name: "Search this directory" }), { target: { value: "c" } })

		expect((await screen.findAllByRole("option")).map(rowName)).toEqual(["c.txt"])
		expect(selectedNames()).toEqual([])
	})

	it("moves the cursor with the arrows, extends with Shift and opens with Enter", () => {
		renderBrowser()

		fireEvent.click(option("Sub"), { detail: 1 })
		press(option("Sub"), { key: "ArrowDown", shiftKey: true })
		expect(selectedNames()).toEqual(["Sub", "a.txt"])

		press(option("a.txt"), { key: "ArrowUp" })
		expect(option("Sub").tabIndex).toBe(0)

		press(option("Sub"), { key: "Enter" })
		expect(screen.getByRole("heading", { name: "Sub" })).toBeDefined()
	})

	it("opens a directory on a double click and starts the next level with nothing selected", () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })
		fireEvent.doubleClick(option("Sub"))

		expect(screen.getByRole("heading", { name: "Sub" })).toBeDefined()
		expect(screen.queryByRole("toolbar", { name: "Selection actions" })).toBeNull()
	})

	it("says a subdirectory gone meanwhile no longer exists, and goes back to the top", () => {
		subLevelError.current = Object.assign(new Error("Directory not found."), { name: "FolderNotFound" })
		renderBrowser()

		fireEvent.doubleClick(option("Sub"))

		expect(screen.getByText("This directory no longer exists")).toBeDefined()
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: /^Back to / }))

		expect(option("a.txt")).toBeDefined()
	})

	it("keeps Try again for a subdirectory that failed for another reason", () => {
		subLevelError.current = new Error("network down")
		renderBrowser()

		fireEvent.doubleClick(option("Sub"))

		expect(screen.queryByText("This directory no longer exists")).toBeNull()
		expect(screen.getByRole("button", { name: "Try again" })).toBeDefined()
	})

	it("opens a file in place", () => {
		renderBrowser()

		fireEvent.doubleClick(option("b.txt"))

		expect(screen.getByText("file hero")).toBeDefined()
	})

	it("comes back from an opened file scrolled where it was, focused on the file's row, the selection kept", async () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })
		screen.getByRole("listbox").scrollTop = 24
		fireEvent.doubleClick(option("c.txt"))
		fireEvent.click(screen.getByRole("button", { name: "file hero" }))

		expect(screen.getByRole("listbox").scrollTop).toBe(24)
		await waitFor(() => {
			expect(document.activeElement).toBe(option("c.txt"))
		})
		expect(selectedNames()).toEqual(["a.txt"])

		// The keys go on from the opened file's row.
		fireEvent.keyDown(option("c.txt"), withCode({ key: "ArrowUp" }))
		expect(option("b.txt").tabIndex).toBe(0)

		// Escape leaves the next one the same way.
		press(option("b.txt"), { key: "Enter" })
		fireEvent.keyDown(document.body, withCode({ key: "Escape" }))
		await waitFor(() => {
			expect(document.activeElement).toBe(option("b.txt"))
		})
	})

	it("starts a subdirectory fresh after a file was opened and closed", async () => {
		renderBrowser()

		screen.getByRole("listbox").scrollTop = 24
		fireEvent.doubleClick(option("c.txt"))
		fireEvent.click(screen.getByRole("button", { name: "file hero" }))
		await waitFor(() => {
			expect(document.activeElement).toBe(option("c.txt"))
		})

		fireEvent.doubleClick(option("Sub"))

		expect(screen.getByRole("heading", { name: "Sub" })).toBeDefined()
		expect(screen.getByRole("listbox").scrollTop).toBe(0)
		expect(option("Sub").tabIndex).toBe(0)
		expect(option("c.txt").tabIndex).toBe(-1)
	})

	it("saves the selection to the visitor's drive in one job, a directory with its link", () => {
		saveable.current = true
		renderBrowser()

		fireEvent.click(option("Sub"), { detail: 1 })
		fireEvent.click(option("b.txt"), { detail: 1, ctrlKey: true })
		fireEvent.click(screen.getByRole("button", { name: "Save to Cloud Drive" }))

		expect(dialog.current?.items).toStrictEqual([{ dir: SUB, link: LINK }, B_TXT])
		expect(dialog.current?.name).toBe("Sub")
		expect(dialog.current?.glyph).toBe("items")
	})

	it("offers no Save for a link the visitor cannot save from", () => {
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })

		expect(screen.getByRole("toolbar", { name: "Selection actions" })).toBeDefined()
		expect(screen.queryByRole("button", { name: "Save to Cloud Drive" })).toBeNull()
	})

	it("downloads a row's file from its menu and says so when it fails", async () => {
		startAnonFileDownload.mockResolvedValueOnce({ status: "too-large" })
		renderBrowser()

		fireEvent.contextMenu(option("a.txt"))

		await act(async () => {
			fireEvent.click(await screen.findByRole("menuitem", { name: /^Download(?! as)/ }))
			await Promise.resolve()
		})

		expect(startAnonFileDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ file: A_TXT, name: "a.txt", size: 1024n }))
		expect(screen.getByText(/^This file is too large to download here/)).toBeDefined()
	})

	it("shows a zip that failed under an opened file once the file is left, without a toast", async () => {
		const toastError = vi.spyOn(toast, "error")
		let finish!: (outcome: AnonDownloadOutcome) => void

		startAnonDirZipDownload.mockReturnValueOnce(
			new Promise(resolve => {
				finish = resolve
			})
		)
		renderBrowser()
		fireEvent.click(screen.getByRole("button", { name: "Download all" }))
		fireEvent.doubleClick(option("a.txt"))

		await act(async () => {
			finish({ status: "too-large" })
			await Promise.resolve()
		})

		expect(toastError).not.toHaveBeenCalled()

		fireEvent.click(screen.getByRole("button", { name: "file hero" }))

		expect(screen.getByText(/^This directory is too large to download here/)).toBeDefined()
	})

	it("names a row's own item in the toast of a download that failed after its level was left", async () => {
		const toastError = vi.spyOn(toast, "error")
		let finish!: (outcome: AnonDownloadOutcome) => void

		startAnonFileDownload.mockReturnValueOnce(
			new Promise(resolve => {
				finish = resolve
			})
		)
		renderBrowser()
		fireEvent.click(option("a.txt"), { detail: 1 })
		fireEvent.click(barButton("Download") ?? document.body)
		fireEvent.doubleClick(option("Sub"))

		await act(async () => {
			finish({ status: "too-large" })
			await Promise.resolve()
		})

		expect(toastError).toHaveBeenCalledExactlyOnceWith("Couldn't download a.txt", {
			description: expect.stringMatching(/^This file is too large to download here/) as string
		})
	})

	it("downloads a subdirectory as a zip from its menu", async () => {
		startAnonDirZipDownload.mockResolvedValueOnce({ status: "success" })
		renderBrowser()

		fireEvent.contextMenu(option("Sub"))

		await act(async () => {
			fireEvent.click(await screen.findByRole("menuitem", { name: /^Download as ZIP/ }))
			await Promise.resolve()
		})

		expect(startAnonDirZipDownload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ dir: { dir: SUB, link: LINK }, name: "Sub" })
		)
	})

	it("downloads the selection as one zip named after the level, with the link beside the listed entries", async () => {
		let finish!: (outcome: AnonDownloadOutcome) => void

		startAnonItemsZipDownload.mockReturnValueOnce(
			new Promise(resolve => {
				finish = resolve
			})
		)
		renderBrowser()

		fireEvent.click(option("Sub"), { detail: 1 })
		fireEvent.click(option("b.txt"), { detail: 1, ctrlKey: true })
		fireEvent.click(barButton("Download") ?? document.body)

		expect(startAnonItemsZipDownload).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ items: [SUB, B_TXT], link: LINK, name: "Photos" })
		)
		expect(barButton("Download")?.hasAttribute("disabled")).toBe(true)

		await act(async () => {
			finish({ status: "too-large" })
			await Promise.resolve()
		})

		expect(barButton("Download")?.hasAttribute("disabled")).toBe(false)
		expect(screen.getByText(/^This selection is too large to download here/)).toBeDefined()
	})

	it("downloads a lone selected file as the file itself", async () => {
		startAnonFileDownload.mockResolvedValueOnce({ status: "success" })
		renderBrowser()

		fireEvent.click(option("a.txt"), { detail: 1 })

		await act(async () => {
			fireEvent.click(barButton("Download") ?? document.body)
			await Promise.resolve()
		})

		expect(startAnonFileDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ file: A_TXT, name: "a.txt" }))
		expect(startAnonItemsZipDownload).not.toHaveBeenCalled()
	})

	it("offers no Download in the bar for a link with downloads disabled", () => {
		renderBrowser({ ...LINK, enableDownload: false })

		fireEvent.click(option("a.txt"), { detail: 1 })

		expect(barButton("Download")).toBeNull()
	})
})
