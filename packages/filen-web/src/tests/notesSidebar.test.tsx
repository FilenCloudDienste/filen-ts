// @vitest-environment jsdom

// The notes sidebar's header actions: the tags empty state's New tag button is gated offline like every other
// create-tag entry point, and Export all and New note run once at a time from every trigger alike. A failed read says
// why and offers a retry, but never takes a held list down.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { Note, NoteTag } from "@filen/sdk-rs"
import { mockNote } from "@/tests/fixtures/notes"
import { testUuid } from "@/tests/support/uuid"
import "@/lib/i18n"

const {
	online,
	view,
	notesData,
	failed,
	refetchNotes,
	refetchTags,
	createNote,
	openCreateTagDialog,
	exportAllNotes,
	toastNotesExportOutcome
} = vi.hoisted(() => ({
	online: { current: true },
	view: { mode: "notes" },
	notesData: { current: [] as Note[] | undefined },
	failed: { notes: null as Error | null, tags: null as Error | null },
	refetchNotes: vi.fn(() => Promise.resolve()),
	refetchTags: vi.fn(() => Promise.resolve()),
	createNote: vi.fn<() => Promise<{ status: "success"; item: Note }>>(),
	openCreateTagDialog: vi.fn(),
	exportAllNotes: vi.fn<(notes: readonly Note[]) => Promise<{ status: "success"; skipped: number }>>(),
	toastNotesExportOutcome: vi.fn()
}))

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }) }))
vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")

	return { queryClient: new QueryClient() }
})
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => online.current }))
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => vi.fn(() => Promise.resolve()),
	useRouter: () => ({ state: { location: { pathname: "/notes" } } }),
	useRouterState: () => "/notes"
}))
vi.mock("@/features/notes/queries/notes", () => ({
	useNotes: () => ({
		status: failed.notes === null ? "success" : "error",
		isPending: false,
		isError: failed.notes !== null,
		error: failed.notes,
		data: notesData.current,
		refetch: refetchNotes
	})
}))
vi.mock("@/features/notes/queries/noteTags", () => ({
	useNoteTags: () => ({
		status: failed.tags === null ? "success" : "error",
		isPending: false,
		isError: failed.tags !== null,
		error: failed.tags,
		data: failed.tags === null ? ([] as NoteTag[]) : undefined,
		refetch: refetchTags
	})
}))
vi.mock("@/features/notes/lib/actions", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/notes/lib/actions")>()),
	createNote
}))
vi.mock("@/features/notes/queries/preferences", () => ({
	useNotesViewModeQuery: () => ({ data: view.mode }),
	useNoteTagsSortByQuery: () => ({ data: undefined })
}))
vi.mock("@/queries/account", () => ({ useAccountQuery: () => ({ data: { id: 1n } }) }))
vi.mock("@/features/notes/hooks/useNoteDialogHost", () => ({
	useNoteDialogHost: () => ({
		openNoteDialog: vi.fn(),
		openTagDialog: vi.fn(),
		openBulkDialog: vi.fn(),
		openCreateTagDialog,
		renderActiveDialog: () => null
	})
}))
vi.mock("@/features/notes/lib/export", () => ({ exportAllNotes, toastNotesExportOutcome }))
vi.mock("@/lib/storage/adapter", () => ({ kvGetJson: () => Promise.resolve(null), kvSetJson: () => Promise.resolve() }))

const { NotesSidebar } = await import("@/features/notes/components/notesSidebar")
const { queryClient } = await import("@/queries/client")
const { QueryClientProvider } = await import("@tanstack/react-query")
const { registerAllActions } = await import("@/lib/keymap/actions")
const { setUserCombo } = await import("@/lib/keymap/registry")
const { liveActionIds } = await import("@/lib/keymap/liveActions")

registerAllActions()

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined
	let reject: (reason: unknown) => void = () => undefined
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})

	return { promise, resolve, reject }
}

function renderSidebar(): void {
	render(
		<QueryClientProvider client={queryClient}>
			<NotesSidebar />
		</QueryClientProvider>
	)
}

async function openMoreMenu(): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "More options" }))
	await screen.findByRole("menuitem", { name: "Export all" })
}

function pressExportAllShortcut(): void {
	document.body.dispatchEvent(
		new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "U", code: "KeyU", ctrlKey: true, shiftKey: true })
	)
}

function exportAllItem(): HTMLElement {
	return screen.getByRole("menuitem", { name: "Export all" })
}

function isDisabled(element: HTMLElement): boolean {
	return element.getAttribute("aria-disabled") === "true" || element.hasAttribute("data-disabled")
}

beforeEach(() => {
	vi.clearAllMocks()
	online.current = true
	view.mode = "notes"
	notesData.current = []
	failed.notes = null
	failed.tags = null
})

afterEach(() => {
	cleanup()
})

describe("the tags empty state's New tag button", () => {
	it("is disabled offline and carries the offline explanation", () => {
		online.current = false
		view.mode = "tags"
		renderSidebar()

		const button = screen.getByRole("button", { name: "New tag" })

		expect(button.getAttribute("aria-disabled")).toBe("true")
		expect(button.getAttribute("title")).toBe("Unavailable while offline")

		fireEvent.click(button)

		expect(openCreateTagDialog).not.toHaveBeenCalled()
	})

	it("opens the create-tag dialog online", () => {
		view.mode = "tags"
		renderSidebar()

		const button = screen.getByRole("button", { name: "New tag" })

		expect(button.hasAttribute("aria-disabled")).toBe(false)
		expect(button.getAttribute("title")).toBeNull()

		fireEvent.click(button)

		expect(openCreateTagDialog).toHaveBeenCalledOnce()
	})
})

describe("Export all", () => {
	it.each(["resolve", "reject"] as const)(
		"runs once for overlapping shortcut and menu triggers and re-enables the menu item after it settles (%s)",
		async settle => {
			await act(() => setUserCombo("notes.exportAll", "mod+shift+u"))
			notesData.current = [mockNote({ uuid: testUuid("a"), title: "a" })]

			const run = deferred<{ status: "success"; skipped: number }>()

			exportAllNotes.mockReturnValueOnce(run.promise)
			renderSidebar()

			pressExportAllShortcut()
			expect(exportAllNotes).toHaveBeenCalledOnce()

			// A second shortcut press while the first run is pending is ignored.
			pressExportAllShortcut()
			expect(exportAllNotes).toHaveBeenCalledOnce()

			// The menu item is disabled meanwhile, and a click on it starts nothing.
			await openMoreMenu()
			expect(isDisabled(exportAllItem())).toBe(true)
			fireEvent.click(exportAllItem())
			expect(exportAllNotes).toHaveBeenCalledOnce()

			await act(async () => {
				if (settle === "resolve") {
					run.resolve({ status: "success", skipped: 0 })
				} else {
					run.reject(new Error("boom"))
				}

				await run.promise.catch(() => undefined)
			})

			if (settle === "reject") {
				expect(toastNotesExportOutcome).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }))
			}

			expect(isDisabled(exportAllItem())).toBe(false)
			exportAllNotes.mockResolvedValueOnce({ status: "success", skipped: 0 })
			fireEvent.click(exportAllItem())
			expect(exportAllNotes).toHaveBeenCalledTimes(2)
		}
	)
})

describe("New note", () => {
	function pressNewNoteShortcut(): void {
		fireEvent.keyDown(document.body, { key: "n", code: "KeyN" })
		fireEvent.keyUp(document.body, { key: "n", code: "KeyN" })
	}

	it.each(["resolve", "reject"] as const)(
		"creates one note for overlapping button and shortcut triggers, and another once it settled (%s)",
		async settle => {
			const run = deferred<{ status: "success"; item: Note }>()

			createNote.mockReturnValueOnce(run.promise)
			renderSidebar()

			const button = screen.getByRole("button", { name: "New note" })

			fireEvent.click(button)
			fireEvent.click(button)
			pressNewNoteShortcut()
			expect(createNote).toHaveBeenCalledOnce()

			await act(async () => {
				if (settle === "resolve") {
					run.resolve({ status: "success", item: mockNote({ uuid: testUuid("a") }) })
				} else {
					run.reject(new Error("boom"))
				}

				await run.promise.catch(() => undefined)
			})

			createNote.mockResolvedValueOnce({ status: "success", item: mockNote({ uuid: testUuid("b") }) })
			pressNewNoteShortcut()
			await waitFor(() => {
				expect(createNote).toHaveBeenCalledTimes(2)
			})
		}
	)
})

describe("a failed read", () => {
	it("says why and retries the notes", () => {
		notesData.current = undefined
		failed.notes = new Error("Disk full")
		renderSidebar()

		expect(screen.getByRole("alert").textContent).toContain("Disk full")
		fireEvent.click(screen.getByRole("button", { name: "Try again" }))
		expect(refetchNotes).toHaveBeenCalledOnce()
		expect(refetchTags).not.toHaveBeenCalled()
	})

	it("retries the tags in the tags view", () => {
		view.mode = "tags"
		failed.tags = new Error("Disk full")
		renderSidebar()

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))
		expect(refetchTags).toHaveBeenCalledOnce()
		expect(refetchNotes).not.toHaveBeenCalled()
	})

	it("keeps the notes it holds when a background refresh fails", () => {
		notesData.current = [mockNote({ uuid: testUuid("a") })]
		failed.notes = new Error("Disk full")
		renderSidebar()

		expect(screen.queryByRole("alert")).toBeNull()
		expect(document.querySelector("ul")).not.toBeNull()
	})
})

describe("the more options menu", () => {
	it("gives every entry an icon", async () => {
		renderSidebar()
		await openMoreMenu()

		for (const item of screen.getAllByRole("menuitem")) {
			expect(item.querySelector("svg"), item.textContent).not.toBeNull()
		}
	})
})

describe("NotesSidebar write keys offline", () => {
	it("are not offered by the palette while offline, and are again once online; local ones stay", () => {
		const writes = [
			"notes.newNote",
			"notes.import",
			"notes.newTag",
			"notes.trash",
			"notes.deletePermanently",
			"notes.rename",
			"notes.duplicate"
		]
		const view = render(
			<QueryClientProvider client={queryClient}>
				<NotesSidebar />
			</QueryClientProvider>
		)

		for (const id of writes) {
			expect(liveActionIds(null)).toContain(id)
		}

		online.current = false
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<NotesSidebar />
			</QueryClientProvider>
		)

		for (const id of writes) {
			expect(liveActionIds(null)).not.toContain(id)
		}

		expect(liveActionIds(null)).toContain("notes.exportAll")
		expect(liveActionIds(null)).toContain("notes.history")

		online.current = true
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<NotesSidebar />
			</QueryClientProvider>
		)

		for (const id of writes) {
			expect(liveActionIds(null)).toContain(id)
		}
	})
})
