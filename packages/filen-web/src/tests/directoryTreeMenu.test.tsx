// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, createEvent, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query"
import type { Dir, File, UuidStr } from "@filen/sdk-rs"

// Every worker call the tree menu could make lands here: opening it must make none.
const { sdkCalls, pasteWhenStillValid, navigate } = vi.hoisted(() => ({
	sdkCalls: [] as string[],
	pasteWhenStillValid: vi.fn((_can: unknown, _destination: () => Promise<unknown>) => Promise.resolve()),
	navigate: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: new Proxy(
		{},
		{
			get: (_target, key) => {
				sdkCalls.push(String(key))

				return () => Promise.reject(new Error("no worker under vitest"))
			}
		}
	)
}))
// The production defaults minus the persister (sqlite, unavailable under vitest).
vi.mock("@/queries/client", () => ({
	queryClient: new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } })
}))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvKeys: () => Promise.resolve([]),
	kvEntriesJson: () => Promise.resolve([]),
	kvDelete: () => Promise.resolve(),
	kvDeletePrefix: () => Promise.resolve()
}))
// The clipboard entries' shortcut badge, reduced to its action id (the registry's combos aren't the point).
vi.mock("@/lib/keymap/kbd", async () => {
	const { createElement: element } = await import("react")
	return { Kbd: ({ action }: { action: string }) => element("span", null, ` ${action}`) }
})
// The paste itself (recheck + copy card / move) is clipboard.test.ts's; here only what it is asked to do.
vi.mock("@/features/drive/lib/clipboardPaste", () => ({ pasteWhenStillValid }))
// Every open level straight from the seeded listings, which is what the tree's query hook selects from them.
vi.mock("@/features/drive/queries/drive", async importOriginal => {
	const original = await importOriginal<typeof import("@/features/drive/queries/drive")>()

	return {
		...original,
		useDirectoryTreeLevelsQuery: (parents: readonly (string | null)[]) =>
			parents.map(uuid => ({
				status: "success",
				isFetching: false,
				data: original.projectTreeChildren(original.cachedListing("drive", uuid) ?? [])
			}))
	}
})
vi.mock("@tanstack/react-router", async importOriginal => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
	useRouterState: ({ select }: { select: (state: unknown) => unknown }) => select({ location: { href: "/drive", pathname: "/drive" } })
}))
// The row's own affordances that are not what these assertions are about.
vi.mock("@/features/drive/hooks/useThumbnail", () => ({ useThumbnail: () => null }))
vi.mock("@/features/drive/hooks/useDriveDropTarget", () => ({
	dropHighlightClass: () => false,
	useDriveDropTarget: () => ({
		isOver: false,
		mode: "move",
		upload: false,
		attach: () => undefined,
		handlers: {
			onDragEnter: () => undefined,
			onDragOver: () => undefined,
			onDragLeave: () => undefined,
			onDrop: () => undefined
		}
	})
}))

import "@/lib/i18n"
import { queryClient } from "@/queries/client"
import { registerAction } from "@/lib/keymap/registry"
import { DRIVE_ACTIONS } from "@/features/drive/lib/keymap"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import { useDriveClipboardStore } from "@/features/drive/store/useDriveClipboardStore"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { DirectoryTree, type DirectoryTreeContext } from "@/features/drive/components/directoryTree"
import { DirectoryTreeMenu } from "@/features/drive/components/directoryTreeMenu"
import { DriveRow } from "@/features/drive/components/driveRow"
import { useDriveClipboard } from "@/features/drive/hooks/useDriveClipboard"
import { liveActionIds } from "@/lib/keymap/liveActions"
import { testUuid } from "@/tests/support/uuid"
import { sizedScrollArea } from "@/tests/support/viewport"

const ROOT = testUuid("root")

function dirItem(label: string, name: string, parent: string): DriveItem {
	return narrowItem({
		uuid: testUuid(label),
		parent: parent as UuidStr,
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	} satisfies Dir)
}

const DOCS = dirItem("docs", "Docs", ROOT)
const INNER = dirItem("inner", "Inner", testUuid("docs"))
const REPORT = narrowItem({
	uuid: testUuid("report"),
	stableUUID: undefined,
	parent: ROOT,
	size: 1n,
	favorited: false,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 0n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: { type: "decoded", data: { name: "report.txt", mime: "text/plain", modified: 0n, size: 1n, key: "key", version: 2 } }
} satisfies File)

// The Cloud Drive root's menu: it is no item, so Open and what it offers as a destination, flat.
const ROOT_ENTRIES = ["Open", "New directory", "New text file", "Office", "Upload files", "Upload directory", "Paste drive.paste"]
// A node's New submenu.
const NEW_ENTRIES = ["New directory", "New text file", "Office", "Upload files", "Upload directory"]

const LISTINGS = new Map<string | null, DriveItem[]>([
	[null, [DOCS, REPORT]],
	[testUuid("docs"), [INNER]]
])

function wrapper({ children }: { children: ReactNode }) {
	return createElement(QueryClientProvider, { client: queryClient, children })
}

// The sidebar's shape: a root row, then the tree below it, all inside the one trigger list.
function renderTree() {
	const tree: DirectoryTreeContext = {
		activePath: [],
		isOpen: uuid => uuid === testUuid("docs"),
		onToggle: () => undefined,
		onNavigate: () => undefined
	}
	const onNavigate = vi.fn()

	render(
		createElement(DirectoryTreeMenu, {
			onNavigate,
			render: createElement(
				"div",
				null,
				createElement("div", { "data-tree-path": "" }, createElement("button", { type: "button" }, "Cloud Drive")),
				createElement(DirectoryTree, { tree, scrollElement: sizedScrollArea(400) })
			)
		}),
		{ wrapper }
	)

	return { onNavigate }
}

// A node's row, or the root's Cloud Drive button. Looked up before a menu opens: an open menu hides the page behind
// it from the accessibility tree.
function rowButton(name: string): HTMLElement {
	return name === "Cloud Drive" ? screen.getByRole("button", { name }) : screen.getByRole("treeitem", { name })
}

async function openMenuOn(element: HTMLElement): Promise<void> {
	await act(async () => {
		fireEvent.contextMenu(element)
		await Promise.resolve()
	})
}

function menuEntries(): string[] {
	return screen.getAllByRole("menuitem").map(entry => entry.textContent.trim())
}

// An entry's label without its key hint (a listing row's menu shows the listing's keys; the tree has none of its own
// but Paste's).
function menuLabels(): string[] {
	return screen.getAllByRole("menuitem").map(entry => {
		const label = entry.cloneNode(true) as HTMLElement

		for (const hint of label.querySelectorAll("[data-slot=menu-shortcut]")) {
			hint.remove()
		}

		return label.textContent.trim()
	})
}

function entry(name: string): HTMLElement {
	const match = screen.getAllByRole("menuitem").find(item => item.textContent.trim().startsWith(name))

	if (match === undefined) {
		throw new Error(`no menu entry "${name}"`)
	}

	return match
}

async function openSubmenu(name: string): Promise<void> {
	const trigger = screen.getByRole("menuitem", { name })

	await act(async () => {
		trigger.focus()
		fireEvent.keyDown(trigger, { key: "ArrowRight" })
		await Promise.resolve()
	})
}

function isDisabled(element: HTMLElement): boolean {
	return element.hasAttribute("data-disabled")
}

beforeAll(() => {
	for (const def of DRIVE_ACTIONS.filter(action => ["drive.copy", "drive.cut", "drive.paste"].includes(action.id))) {
		registerAction(def)
	}
})

beforeEach(() => {
	queryClient.clear()

	for (const [uuid, items] of LISTINGS) {
		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid }), items)
	}

	useDriveClipboardStore.getState().clear()
	useDriveStore.setState({ selectedItems: [] })
	sdkCalls.length = 0
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("sidebar tree menu", () => {
	it("opens on a node with exactly the entries its listing row offers, Paste with the tree's own shortcut", async () => {
		render(
			createElement(DriveRow, {
				item: DOCS,
				index: 0,
				total: 1,
				selected: false,
				active: false,
				variant: "drive",
				start: 0,
				splat: "",
				directorySize: undefined,
				selectedItems: [],
				onPointerSelect: () => undefined,
				onCursorMove: () => undefined,
				onOpen: () => undefined,
				onDialogAction: () => undefined,
				destinationActions: () => ({
					newDirectory: () => undefined,
					newTextFile: () => undefined,
					newOffice: () => undefined,
					pickFiles: () => undefined,
					pickDirectory: () => undefined
				}),
				registerRef: () => undefined
			}),
			{ wrapper }
		)
		await openMenuOn(screen.getByRole("option"))
		const rowEntries = menuLabels()
		cleanup()

		renderTree()
		await openMenuOn(rowButton("Docs"))

		// The listing's mod+v pastes into the listing on screen, the tree's into the focused node.
		expect(rowEntries.slice(0, 3)).toEqual(["Open", "New", "Paste"])
		expect(rowEntries).toContain("Rename")
		expect(menuEntries()).toEqual(rowEntries.map(label => (label === "Paste" ? "Paste drive.paste" : label)))
	})

	it("collapses a node's create and upload entries into its New submenu", async () => {
		renderTree()
		await openMenuOn(rowButton("Docs"))
		await openSubmenu("New")

		expect(menuEntries().filter(label => NEW_ENTRIES.includes(label))).toEqual(NEW_ENTRIES)
	})

	it("disables the New submenu and the root's create and upload entries offline", async () => {
		onlineManager.setOnline(false)
		renderTree()
		const root = rowButton("Cloud Drive")

		await openMenuOn(rowButton("Docs"))
		expect(isDisabled(screen.getByRole("menuitem", { name: "New" }))).toBe(true)

		await openMenuOn(root)
		expect(NEW_ENTRIES.map(label => isDisabled(entry(label)))).toEqual([true, true, true, true, true])
	})

	it("opens on the Cloud Drive root with the destination entries alone", async () => {
		renderTree()
		await openMenuOn(rowButton("Cloud Drive"))

		expect(menuEntries()).toEqual(ROOT_ENTRIES)
	})

	it("keeps the browser's own menu off every row", async () => {
		renderTree()
		const list = screen.getByRole("tree", { name: "Directory tree" })
		const event = createEvent.contextMenu(list)

		await act(async () => {
			fireEvent(list, event)
			await Promise.resolve()
		})

		expect(event.defaultPrevented).toBe(false)
		expect(screen.queryAllByRole("menuitem")).toHaveLength(0)
	})

	// The Menu key and Shift+F10 fire contextmenu on the focused element, which is what this dispatches.
	it("opens for the focused node from the keyboard's contextmenu, and hands focus back on close", async () => {
		renderTree()
		const inner = rowButton("Inner")

		inner.focus()
		await openMenuOn(inner)
		expect(entry("Open")).toBeTruthy()

		await act(async () => {
			fireEvent.keyDown(entry("Open"), { key: "Escape" })
			await Promise.resolve()
		})

		expect(screen.queryAllByRole("menuitem")).toHaveLength(0)
		expect(document.activeElement).toBe(inner)
	})

	it("opens without a single worker call", async () => {
		renderTree()
		const root = rowButton("Cloud Drive")

		await openMenuOn(rowButton("Docs"))
		await openMenuOn(root)

		expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0)
		expect(sdkCalls).toEqual([])
	})

	it("opens the node it was opened on", async () => {
		const { onNavigate } = renderTree()

		await openMenuOn(rowButton("Inner"))
		fireEvent.click(entry("Open"))

		expect(onNavigate).toHaveBeenCalledExactlyOnceWith([testUuid("docs"), testUuid("inner")])
	})

	it("offers Paste only where the clipboard can land: never into a copied directory or below it", async () => {
		act(() => {
			useDriveClipboardStore.getState().set({ mode: "copy", items: [DOCS] })
		})
		renderTree()
		const root = rowButton("Cloud Drive")

		await openMenuOn(rowButton("Inner"))
		expect(isDisabled(entry("Paste"))).toBe(true)

		await openMenuOn(root)
		expect(isDisabled(entry("Paste"))).toBe(false)
	})

	it("refuses a cut back into its own parent, and pastes it elsewhere under the node's name", async () => {
		act(() => {
			useDriveClipboardStore.getState().set({ mode: "cut", items: [REPORT] })
		})
		renderTree()
		const inner = rowButton("Inner")

		await openMenuOn(rowButton("Cloud Drive"))
		expect(isDisabled(entry("Paste"))).toBe(true)

		await openMenuOn(inner)
		fireEvent.click(entry("Paste"))

		expect(pasteWhenStillValid).toHaveBeenCalledOnce()
		const [canPasteEntry, destination] = pasteWhenStillValid.mock.calls[0] ?? []
		await expect(destination?.()).resolves.toEqual({ uuid: testUuid("inner"), name: "Inner" })

		// Judged again as things are when the recheck settles, not as the menu saw them.
		const judge = canPasteEntry as (entry: unknown) => boolean
		const entryNow = useDriveClipboardStore.getState().entry

		expect(judge(entryNow)).toBe(true)
		onlineManager.setOnline(false)
		expect(judge(entryNow)).toBe(false)
		onlineManager.setOnline(true)
		queryClient.setQueryData(driveListingQueryKey({ variant: "drive", uuid: testUuid("inner") }), [REPORT])
		expect(judge(entryNow)).toBe(false)
	})

	// The sidebar precedes the listing in the page: standing pickers there would be the first file inputs
	// any page-wide lookup finds, and they upload into whatever the tree last targeted.
	it("mounts its own pickers only while the menu or an upload it started is in use", async () => {
		renderTree()
		const docs = rowButton("Docs")

		expect(document.querySelectorAll('input[type="file"]')).toHaveLength(0)

		await openMenuOn(docs)
		await openSubmenu("New")
		expect(screen.getByTestId("drive-tree-upload-files-input")).toBeTruthy()
		expect(screen.getByTestId("drive-tree-upload-directory-input")).toBeTruthy()
		expect(screen.queryByTestId("drive-upload-directory-input")).toBeNull()

		await act(async () => {
			fireEvent.click(entry("Upload files"))
			await Promise.resolve()
		})

		expect(screen.queryAllByRole("menuitem")).toHaveLength(0)
		const picker = screen.getByTestId("drive-tree-upload-files-input")

		act(() => {
			picker.dispatchEvent(new Event("cancel"))
		})

		expect(document.querySelectorAll('input[type="file"]')).toHaveLength(0)
	})
})

describe("sidebar tree clipboard shortcuts", () => {
	// mod resolves to Ctrl off macOS, which is what jsdom reports.
	function press(target: Element, key: "c" | "x" | "v"): Event {
		const event = createEvent.keyDown(target, { key, code: `Key${key.toUpperCase()}`, ctrlKey: true })

		fireEvent(target, event)

		return event
	}

	it("copies and cuts the focused node's directory, and keeps the listing's own shortcut out of it", () => {
		const documentKeydown = vi.fn()
		document.addEventListener("keydown", documentKeydown)
		renderTree()
		const docs = rowButton("Docs")

		docs.focus()
		expect(press(docs, "c").defaultPrevented).toBe(true)
		expect(useDriveClipboardStore.getState().entry).toEqual({ mode: "copy", items: [DOCS] })

		expect(press(docs, "x").defaultPrevented).toBe(true)
		expect(useDriveClipboardStore.getState().entry?.mode).toBe("cut")

		document.removeEventListener("keydown", documentKeydown)
		expect(documentKeydown).not.toHaveBeenCalled()
	})

	it("pastes into the focused node, and stands down where it can't", () => {
		act(() => {
			useDriveClipboardStore.getState().set({ mode: "copy", items: [DOCS] })
		})
		renderTree()
		const inner = rowButton("Inner")
		const root = rowButton("Cloud Drive")

		inner.focus()
		expect(press(inner, "v").defaultPrevented).toBe(false)
		expect(pasteWhenStillValid).not.toHaveBeenCalled()

		root.focus()
		expect(press(root, "v").defaultPrevented).toBe(true)
		expect(pasteWhenStillValid).toHaveBeenCalledOnce()
	})

	it("dims a cut node until the clipboard changes", () => {
		renderTree()
		const row = rowButton("Docs").closest("[data-tree-path]")

		act(() => {
			useDriveClipboardStore.getState().set({ mode: "cut", items: [DOCS] })
		})
		expect(row?.hasAttribute("data-cut")).toBe(true)

		act(() => {
			useDriveClipboardStore.getState().set({ mode: "copy", items: [DOCS] })
		})
		expect(row?.hasAttribute("data-cut")).toBe(false)
	})
})

// Offline nothing can be pasted: the tree's and the listing's drive.paste are off, so the palette leaves them out.
describe("drive.paste offline", () => {
	afterEach(() => {
		onlineManager.setOnline(true)
	})

	it("in the tree, is not offered while offline, and is again once online", () => {
		renderTree()
		const docs = rowButton("Docs")

		expect(liveActionIds(docs)).toContain("drive.paste")

		act(() => {
			onlineManager.setOnline(false)
		})
		expect(liveActionIds(docs)).not.toContain("drive.paste")

		act(() => {
			onlineManager.setOnline(true)
		})
		expect(liveActionIds(docs)).toContain("drive.paste")
	})

	it("in the listing, is not offered while offline, and is again once online", () => {
		const view = renderHook(
			({ isOnline }: { isOnline: boolean }) =>
				useDriveClipboard({ variant: "drive", uuid: null, ancestry: [], listing: [], selectedItems: [], isOnline }),
			{ wrapper, initialProps: { isOnline: true } }
		)

		expect(liveActionIds(null)).toContain("drive.paste")

		view.rerender({ isOnline: false })
		expect(liveActionIds(null)).not.toContain("drive.paste")

		view.rerender({ isOnline: true })
		expect(liveActionIds(null)).toContain("drive.paste")
	})
})
