// @vitest-environment jsdom

// The desktop app's Offline section: the marked items as columns, their actions, Sync now, and the route's browser guard.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { compareNames } from "@filen/shared"
import type { DesktopOfflineEntry, DesktopOfflineItem, DesktopOfflineStatus } from "@filen/shared/desktop"
import "@/lib/i18n"

const { offline, desktop, online, status, actions, openStored, navigate } = vi.hoisted(() => ({
	offline: {
		items: vi.fn(),
		listDirectory: vi.fn()
	},
	desktop: { present: true },
	online: { current: true },
	status: { current: null as DesktopOfflineStatus | null },
	actions: { retryOffline: vi.fn(), unmarkOffline: vi.fn(), syncOfflineNow: vi.fn() },
	openStored: vi.fn(() => Promise.resolve()),
	navigate: vi.fn(() => Promise.resolve())
}))

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	desktopBridge: () => (desktop.present ? { offline } : undefined),
	isDesktopApp: () => desktop.present
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => online.current }))
vi.mock("@/features/offline/lib/offlineStore", () => ({
	useOfflineStatus: () => status.current,
	useOfflineMarks: () => ({ files: new Set(), directories: new Set(), roots: new Set(["root-dir"]) }),
	onOfflineChanged: () => () => undefined
}))
vi.mock("@/features/offline/lib/offlineActions", () => actions)
vi.mock("@/features/openInApp/lib/openInApp", () => ({ openStoredInDefaultApp: openStored }))
vi.mock("@/lib/virtualList", () => {
	// One engine for a list's life, as the real hook's.
	const handle = { scrollToIndex: () => undefined }

	return {
		useVirtualList: ({ count, scrollMargin }: { count: number; scrollMargin: number }) => ({
			virtualItems: Array.from({ length: count }, (_, index) => ({ index, key: index, start: scrollMargin + index * 40 })),
			totalSize: count * 40,
			handle
		})
	}
})
vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: object) => ({ options }),
	redirect: (options: object) => ({ redirect: options }),
	Outlet: () => null,
	Link: ({ children }: { children: ReactNode }) => <a href="/offline">{children}</a>,
	useNavigate: () => navigate
}))

const { registerAllActions } = await import("@/lib/keymap/actions")

registerAllActions()

const { OfflineSection } = await import("@/features/offline/screens/offlineSection")
const { OfflineEntryList } = await import("@/features/offline/components/offlineEntryList")
const { offlineRowsOfEntries } = await import("@/features/offline/lib/offlineRows")
const { Route } = await import("@/routes/_app/offline")

function item(overrides: Partial<DesktopOfflineItem> & Pick<DesktopOfflineItem, "uuid" | "name" | "kind">): DesktopOfflineItem {
	return {
		scope: "own",
		parentUuid: null,
		markedAt: 0,
		state: "ready",
		error: null,
		size: 0,
		files: 1,
		storedFiles: 1,
		stableUuid: null,
		...overrides
	}
}

const ITEMS: DesktopOfflineItem[] = [
	item({ uuid: "lease", name: "Lease.pdf", kind: "file", size: 2048, state: "error", error: { code: "storageFull" }, storedFiles: 0 }),
	item({ uuid: "photos", name: "Photos 2026", kind: "directory", size: 2048, files: 1204, storedFiles: 1180, state: "downloading" }),
	item({ uuid: "contracts", name: "Contracts", kind: "directory", size: 1024, files: 240, storedFiles: 240 }),
	item({ uuid: "notes", name: "notes 10.txt", kind: "file", size: 10, stableUuid: "stable" })
]

function rowOf(name: string): HTMLElement {
	const row = screen.getByText(name).closest<HTMLElement>('[role="option"]')

	if (row === null) {
		throw new Error(`no row for ${name}`)
	}

	return row
}

let client: QueryClient

async function renderSection(
	uuid: string | null = null,
	name: string | undefined = uuid === null ? undefined : "Contracts"
): Promise<void> {
	client = new QueryClient()

	render(
		<QueryClientProvider client={client}>
			<OfflineSection
				uuid={uuid}
				name={name}
			/>
		</QueryClientProvider>
	)
	// Until both reads settled, then a task for the observers to render them.
	await waitFor(() => {
		expect(client.getQueryState(["offline", "items"])?.status).not.toBe("pending")

		if (uuid !== null) {
			expect(client.getQueryState(["offline", "directory", uuid])?.status).not.toBe("pending")
		}
	})
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

beforeEach(() => {
	desktop.present = true
	online.current = true
	status.current = { items: 4, errors: 1, totalBytes: 5130, syncing: false }
	offline.items.mockResolvedValue({ ok: true, value: ITEMS })
})

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("OfflineSection", () => {
	it("columns show size, stored files and status; errored roots show Retry, disabled offline", async () => {
		await renderSection()

		// Directories first, then by name.
		expect(screen.getAllByRole("option").map(row => row.dataset["uuid"])).toEqual(["contracts", "photos", "lease", "notes"])
		expect(within(rowOf("Contracts")).getByText("240 / 240")).toBeTruthy()
		expect(within(rowOf("Contracts")).getByText("Up to date")).toBeTruthy()
		expect(within(rowOf("Photos 2026")).getByText("1180 / 1204")).toBeTruthy()
		expect(within(rowOf("Photos 2026")).getByText("Downloading")).toBeTruthy()
		expect(within(rowOf("Contracts")).getByText("1 KiB")).toBeTruthy()

		const retry = within(rowOf("Lease.pdf")).getByRole("button", { name: "Retry" })

		fireEvent.click(retry)
		expect(actions.retryOffline).toHaveBeenCalledWith(["lease"])
		expect(screen.getByText("Total 5.01 KiB · 4 items")).toBeTruthy()

		cleanup()
		online.current = false
		await renderSection()
		expect(within(rowOf("Lease.pdf")).getByRole("button", { name: "Retry" }).hasAttribute("disabled")).toBe(true)
	})

	it("a file opens in its default app; a directory opens its level", async () => {
		await renderSection()

		fireEvent.doubleClick(screen.getByText("notes 10.txt"))
		expect(openStored).toHaveBeenCalledWith(expect.objectContaining({ uuid: "notes", stableUuid: "stable", scope: "own" }))

		fireEvent.doubleClick(screen.getByText("Contracts"))
		expect(navigate).toHaveBeenCalledWith({ to: "/offline/$uuid", params: { uuid: "contracts" }, search: { name: "Contracts" } })
		// A file the store has yet to keep has nothing to open.
		openStored.mockClear()
		fireEvent.doubleClick(screen.getByText("Lease.pdf"))
		expect(openStored).not.toHaveBeenCalled()
	})

	it("rows select as Drive's do: a click, Ctrl/Cmd toggles, Shift a range", async () => {
		await renderSection()

		const selected = () =>
			screen
				.getAllByRole("option")
				.filter(row => row.getAttribute("aria-selected") === "true")
				.map(row => row.dataset["uuid"])

		expect(screen.getByRole("listbox", { name: "Offline" }).getAttribute("aria-multiselectable")).toBe("true")
		fireEvent.click(rowOf("Contracts"))
		expect(selected()).toEqual(["contracts"])
		fireEvent.click(rowOf("Lease.pdf"), { ctrlKey: true })
		expect(selected()).toEqual(["contracts", "lease"])
		fireEvent.click(rowOf("notes 10.txt"), { shiftKey: true })
		expect(selected()).toEqual(["lease", "notes"])
		// A click does not open.
		expect(navigate).not.toHaveBeenCalled()
		expect(openStored).not.toHaveBeenCalled()

		// Select all and clear are the listbox's own, never the page's.
		const outside = vi.fn()

		document.addEventListener("keydown", outside)
		rowOf("notes 10.txt").focus()
		fireEvent.keyDown(rowOf("notes 10.txt"), { key: "a", code: "KeyA", ctrlKey: true, metaKey: true })
		expect(selected()).toEqual(["contracts", "photos", "lease", "notes"])
		fireEvent.keyDown(rowOf("notes 10.txt"), { key: "Escape", code: "Escape" })
		expect(selected()).toEqual([])
		expect(outside).not.toHaveBeenCalled()
		document.removeEventListener("keydown", outside)
	})

	it("arrows move the cursor, type-ahead jumps and Enter opens it", async () => {
		await renderSection()

		const listbox = screen.getByRole("listbox", { name: "Offline" })

		// Keys reach the listbox from its focused row, as they do from a real keyboard.
		function press(name: string, key: string, code?: string): void {
			rowOf(name).focus()
			fireEvent.keyDown(rowOf(name), { key, code })
		}

		fireEvent.click(rowOf("Contracts"))
		press("Contracts", "ArrowDown")
		expect(rowOf("Photos 2026").getAttribute("tabindex")).toBe("0")
		press("Photos 2026", "n")
		expect(rowOf("notes 10.txt").getAttribute("tabindex")).toBe("0")
		press("notes 10.txt", "Enter", "Enter")
		await waitFor(() => {
			expect(openStored).toHaveBeenCalledWith(expect.objectContaining({ uuid: "notes" }))
		})
		expect(listbox.contains(document.activeElement)).toBe(true)
	})

	it("Remove and Retry act on the selection in one store call each", async () => {
		await renderSection()

		fireEvent.click(rowOf("Contracts"))
		fireEvent.click(rowOf("Lease.pdf"), { ctrlKey: true })
		fireEvent.contextMenu(rowOf("Lease.pdf"))

		const menu = await screen.findByRole("menu")

		// Open is one row's; several rows have none.
		expect(within(menu).queryByRole("menuitem", { name: "Open" })).toBeNull()
		fireEvent.click(within(menu).getByRole("menuitem", { name: "Retry" }))
		expect(actions.retryOffline).toHaveBeenCalledExactlyOnceWith(["lease"])

		fireEvent.contextMenu(rowOf("Contracts"))
		fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Remove offline copy" }))
		expect(actions.unmarkOffline).toHaveBeenCalledExactlyOnceWith(["contracts", "lease"])

		// A right-click outside the selection acts on that row alone.
		fireEvent.contextMenu(rowOf("notes 10.txt"))
		await waitFor(() => {
			expect(rowOf("notes 10.txt").getAttribute("aria-selected")).toBe("true")
		})
		expect(rowOf("Contracts").getAttribute("aria-selected")).toBe("false")
	})

	it("Sync now is disabled offline and while syncing", async () => {
		await renderSection()

		const syncNow = screen.getByRole("button", { name: "Sync now" })

		expect(syncNow.hasAttribute("disabled")).toBe(false)
		fireEvent.click(syncNow)
		expect(actions.syncOfflineNow).toHaveBeenCalledTimes(1)

		cleanup()
		status.current = { items: 4, errors: 1, totalBytes: 5130, syncing: true }
		await renderSection()
		expect(screen.getByRole("button", { name: "Sync now" }).hasAttribute("disabled")).toBe(true)

		cleanup()
		status.current = { items: 4, errors: 1, totalBytes: 5130, syncing: false }
		online.current = false
		await renderSection()
		expect(screen.getByRole("button", { name: "Sync now" }).hasAttribute("disabled")).toBe(true)
	})

	it("shows the empty state with its hint when nothing is marked", async () => {
		offline.items.mockResolvedValue({ ok: true, value: [] })
		await renderSection()

		expect(screen.getByText("Nothing is available offline yet")).toBeTruthy()
		expect(screen.getByText(/Choose Make available offline/)).toBeTruthy()
	})

	it("a stored directory lists its children, a marked one removable", async () => {
		const entry = (uuid: string, name: string, kind: "file" | "directory", stored = true): DesktopOfflineEntry => ({
			uuid,
			root: "contracts",
			parentUuid: "contracts",
			kind,
			name,
			path: name,
			size: 5,
			mime: null,
			lastModified: null,
			created: null,
			timestamp: 0,
			color: null,
			stableUuid: kind === "file" ? `${uuid}-stable` : null,
			stored
		})

		offline.listDirectory.mockResolvedValue({
			ok: true,
			value: [entry("a", "a.txt", "file"), entry("sub", "Sub", "directory"), entry("b", "b.txt", "file", false)]
		})
		await renderSection("contracts")

		expect(offline.listDirectory).toHaveBeenCalledWith("contracts")
		expect(screen.getAllByRole("option").map(row => row.dataset["uuid"])).toEqual(["sub", "a", "b"])
		// A file the store has yet to keep says why it cannot open.
		expect(within(rowOf("b.txt")).getByText("Downloading")).toBeTruthy()
		fireEvent.doubleClick(screen.getByText("b.txt"))
		expect(openStored).not.toHaveBeenCalled()
		expect(within(rowOf("a.txt")).queryByText("Downloading")).toBeNull()
		fireEvent.doubleClick(screen.getByText("a.txt"))
		// The entry's scope comes from its marked item.
		expect(openStored).toHaveBeenCalledWith(expect.objectContaining({ uuid: "a", scope: "own", stableUuid: "a-stable" }))
	})

	it("the title is the store's name, not the link's, which goes stale after a rename", async () => {
		const child = (uuid: string, name: string, path: string): DesktopOfflineEntry => ({
			uuid,
			root: "contracts",
			parentUuid: "x",
			kind: "file",
			name,
			path,
			size: 1,
			mime: null,
			lastModified: null,
			created: null,
			timestamp: 0,
			color: null,
			stableUuid: null,
			stored: true
		})
		const heading = () => screen.getByRole("heading", { level: 1 }).textContent

		// A marked directory: its item's name.
		offline.listDirectory.mockResolvedValue({ ok: true, value: [] })
		await renderSection("contracts", "Old name")
		expect(heading()).toBe("OfflineContracts")

		// Below it: the last name of its path, read off its children.
		cleanup()
		offline.listDirectory.mockResolvedValue({ ok: true, value: [child("f", "f.txt", "2026/Renamed/f.txt")] })
		await renderSection("sub", "Old name")
		expect(heading()).toBe("OfflineRenamed")

		// An empty directory below it tells nothing: the link's name.
		cleanup()
		offline.listDirectory.mockResolvedValue({ ok: true, value: [] })
		await renderSection("sub", "Old name")
		expect(heading()).toBe("OfflineOld name")
	})

	it("the marked items read no directory", async () => {
		await renderSection()
		expect(client.getQueryCache().findAll({ queryKey: ["offline", "directory"] })).toEqual([])
	})

	it("a directory the store no longer holds goes back to the marked items", async () => {
		offline.listDirectory.mockResolvedValue({ ok: true, value: null })
		await renderSection("contracts")

		await waitFor(() => {
			expect(navigate).toHaveBeenCalledWith({ to: "/offline", replace: true })
		})
		expect(screen.queryByText("This directory is empty")).toBeNull()
	})
})

describe("OfflineEntryList", () => {
	it("a directory calls onOpenDirectory and an empty list shows its title", () => {
		const onOpenDirectory = vi.fn()
		const rows = offlineRowsOfEntries(
			[
				{
					uuid: "d",
					root: "r",
					parentUuid: "r",
					kind: "directory",
					name: "Docs",
					path: "Docs",
					size: 0,
					mime: null,
					lastModified: null,
					created: null,
					timestamp: 0,
					color: null,
					stableUuid: null,
					stored: true
				}
			],
			new Set(),
			new Map([["r", "shared"]])
		)

		expect(rows[0]?.scope).toBe("shared")
		render(
			<OfflineEntryList
				rows={rows}
				emptyTitle="Empty"
				onOpenDirectory={onOpenDirectory}
			/>
		)
		fireEvent.doubleClick(screen.getByText("Docs"))
		expect(onOpenDirectory).toHaveBeenCalledWith(rows[0])

		cleanup()
		render(
			<OfflineEntryList
				rows={[]}
				emptyTitle="This directory is empty"
				onOpenDirectory={onOpenDirectory}
			/>
		)
		expect(screen.getByText("This directory is empty")).toBeTruthy()
	})

	function fileRows(count: number) {
		return offlineRowsOfEntries(
			Array.from({ length: count }, (_, index) => ({
				uuid: `f${String(index)}`,
				root: "r",
				parentUuid: "r",
				kind: "file" as const,
				name: `file ${String(index).padStart(3, "0")}.txt`,
				path: `file ${String(index).padStart(3, "0")}.txt`,
				size: 1,
				mime: null,
				lastModified: null,
				created: null,
				timestamp: 0,
				color: null,
				stableUuid: null,
				stored: true
			})),
			new Set(),
			new Map([["r", "own"]])
		)
	}

	it("orders names as every other list does, directories first, whatever the store's order", () => {
		const names = ["résumé.pdf", "_draft.docx", "10 end.docx", "(old) plan.docx", "resume.pdf", "2 body.docx", "1 intro.docx"]
		const rowsOf = (ordered: readonly string[]) =>
			offlineRowsOfEntries(
				[...ordered, "zz"].map(name => ({
					uuid: name,
					root: "r",
					parentUuid: "r",
					kind: name === "zz" ? ("directory" as const) : ("file" as const),
					name,
					path: name,
					size: 1,
					mime: null,
					lastModified: null,
					created: null,
					timestamp: 0,
					color: null,
					stableUuid: null,
					stored: true
				})),
				new Set(),
				new Map([["r", "own"]])
			).map(row => row.name)
		const expected = ["zz", ...[...names].sort(compareNames)]

		expect(expected.slice(1, 6)).toEqual(["1 intro.docx", "2 body.docx", "10 end.docx", "(old) plan.docx", "_draft.docx"])
		expect(rowsOf(names)).toEqual(expected)
		expect(rowsOf(names.toReversed())).toEqual(expected)
	})

	it("several rows with nothing to offer open no menu; with a marked item among them, or one row alone, they do", async () => {
		const rows = fileRows(3).map((row, index) => (index === 2 ? { ...row, root: true } : row))

		render(
			<OfflineEntryList
				rows={rows}
				emptyTitle=""
				onOpenDirectory={vi.fn()}
			/>
		)

		const trigger = (name: string) => within(rowOf(name)).getByRole("button", { name: "More actions" })

		fireEvent.click(rowOf("file 000.txt"))
		fireEvent.click(rowOf("file 001.txt"), { ctrlKey: true })

		// The browser's own menu stays away too.
		expect(fireEvent.contextMenu(rowOf("file 001.txt"))).toBe(false)
		expect(screen.queryByRole("menu")).toBeNull()

		// The dead trigger keeps its focus and leaves the selection alone.
		act(() => {
			trigger("file 001.txt").focus()
		})
		expect(document.activeElement).toBe(trigger("file 001.txt"))
		expect(trigger("file 001.txt").getAttribute("aria-disabled")).toBe("true")
		fireEvent.mouseDown(trigger("file 001.txt"))
		fireEvent.click(trigger("file 001.txt"))
		expect(screen.queryByRole("menu")).toBeNull()
		expect(rowOf("file 000.txt").getAttribute("aria-selected")).toBe("true")

		// A row outside the selection keeps its own.
		expect(trigger("file 002.txt").getAttribute("aria-disabled")).not.toBe("true")

		fireEvent.click(rowOf("file 002.txt"), { ctrlKey: true })
		expect(trigger("file 001.txt").getAttribute("aria-disabled")).not.toBe("true")
		fireEvent.contextMenu(rowOf("file 001.txt"))

		const menu = await screen.findByRole("menu")

		expect(
			within(menu)
				.getAllByRole("menuitem")
				.map(one => one.textContent)
		).toEqual(["Remove offline copy"])
		fireEvent.keyDown(menu, { key: "Escape", code: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})

		fireEvent.click(rowOf("file 000.txt"))
		fireEvent.contextMenu(rowOf("file 000.txt"))
		expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Open" })).toBeTruthy()
	})

	it("merged, PageDown moves a screenful of the shared scroller, not of every row", () => {
		const scroller = document.createElement("div")

		Object.defineProperty(scroller, "clientHeight", { value: 32 + 5 * 40 })
		render(
			<OfflineEntryList
				rows={fileRows(100)}
				emptyTitle=""
				onOpenDirectory={vi.fn()}
				scrollElement={scroller}
				scrollMargin={0}
				scrollPadding={0}
			/>
		)
		fireEvent.click(rowOf("file 000.txt"))
		rowOf("file 000.txt").focus()
		fireEvent.keyDown(rowOf("file 000.txt"), { key: "PageDown", code: "PageDown" })

		expect(rowOf("file 005.txt").tabIndex).toBe(0)
	})

	it("rows gone from the list leave the selection, so Escape is the page's again", () => {
		const rows = fileRows(3)
		const { rerender } = render(
			<OfflineEntryList
				rows={rows}
				emptyTitle=""
				onOpenDirectory={vi.fn()}
			/>
		)

		fireEvent.click(rowOf("file 001.txt"))
		fireEvent.click(rowOf("file 002.txt"), { ctrlKey: true })
		rerender(
			<OfflineEntryList
				rows={rows.slice(0, 1)}
				emptyTitle=""
				onOpenDirectory={vi.fn()}
			/>
		)

		const outside = vi.fn()

		document.addEventListener("keydown", outside)
		rowOf("file 000.txt").focus()
		fireEvent.keyDown(rowOf("file 000.txt"), { key: "Escape", code: "Escape" })
		document.removeEventListener("keydown", outside)

		expect(outside).toHaveBeenCalledTimes(1)
	})
})

describe("/offline", () => {
	it("the route sends a browser to Drive", () => {
		const beforeLoad = (Route as unknown as { options: { beforeLoad: () => void } }).options.beforeLoad

		desktop.present = false
		expect(beforeLoad).toThrow(expect.objectContaining({ redirect: { to: "/drive/$", params: { _splat: "" } } }) as Error)
		desktop.present = true
		expect(beforeLoad).not.toThrow()
	})
})
