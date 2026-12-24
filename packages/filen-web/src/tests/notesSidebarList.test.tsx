// @vitest-environment jsdom

// The notes sidebar with its rows drawn: which note Delete and Shift+Delete act on, and what a scroll renders again.
// notesSidebar.tsx and noteRow.tsx run through the React Compiler here, as in the app (vitest.config.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createElement, useSyncExternalStore, type MouseEvent, type ReactNode } from "react"
import type { Note } from "@filen/sdk-rs"
import { mockNote, mockNoteTag } from "@/tests/fixtures/notes"
import { testUuid } from "@/tests/support/uuid"
import "@/lib/i18n"

const { router, linkRenders, notesData, sdkApi, openBulkDialog, openNoteDialog } = vi.hoisted(() => {
	const listeners = new Set<() => void>()

	return {
		router: {
			pathname: "/notes",
			subscribe: (listener: () => void) => {
				listeners.add(listener)

				return () => {
					listeners.delete(listener)
				}
			},
			go: (uuid: string) => {
				router.pathname = `/notes/${uuid}`

				for (const listener of listeners) {
					listener()
				}

				return Promise.resolve()
			}
		},
		linkRenders: new Map<string, number>(),
		notesData: { current: [] as Note[] },
		sdkApi: { trashNote: vi.fn((note: Note) => Promise.resolve({ ...note, trash: true })), createNote: vi.fn<() => Promise<Note>>() },
		openBulkDialog: vi.fn(),
		openNoteDialog: vi.fn()
	}
})

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }) }))
vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")

	return { queryClient: new QueryClient() }
})
vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@tanstack/react-router", () => {
	const navigate = ({ params }: { params: { uuid: string } }) => router.go(params.uuid)

	return {
		Link: ({
			to: _to,
			params,
			onClick,
			children,
			...rest
		}: {
			to: string
			params: { uuid: string }
			onClick: (event: MouseEvent<HTMLAnchorElement>) => void
			children?: ReactNode
		}) => {
			linkRenders.set(params.uuid, (linkRenders.get(params.uuid) ?? 0) + 1)

			return createElement(
				"a",
				{
					...rest,
					href: `/notes/${params.uuid}`,
					onClick: (event: MouseEvent<HTMLAnchorElement>) => {
						onClick(event)

						if (!event.defaultPrevented) {
							event.preventDefault()
							void router.go(params.uuid)
						}
					}
				},
				children
			)
		},
		useNavigate: () => navigate,
		useRouter: () => ({ state: { location: router } }),
		useRouterState: () => useSyncExternalStore(router.subscribe, () => router.pathname)
	}
})
vi.mock("@/features/notes/queries/notes", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/notes/queries/notes")>()

	return { ...actual, useNotes: () => ({ status: "success", isPending: false, isError: false, data: notesData.current }) }
})
vi.mock("@/features/notes/queries/noteTags", () => ({
	useNoteTags: () => ({ status: "success", isPending: false, isError: false, data: [] })
}))
vi.mock("@/features/notes/queries/preferences", () => ({
	useNotesViewModeQuery: () => ({ data: "notes" }),
	useNoteTagsSortByQuery: () => ({ data: undefined }),
	readDefaultNoteType: () => Promise.resolve("text")
}))
vi.mock("@/queries/account", () => ({ useAccountQuery: () => ({ data: { id: 1n } }), accountQueryGet: () => ({ id: 1n }) }))
vi.mock("@/features/notes/hooks/useNoteDialogHost", () => {
	const host = {
		openNoteDialog,
		openTagDialog: vi.fn(),
		openBulkDialog,
		openCreateTagDialog: vi.fn(),
		renderActiveDialog: () => null
	}

	return { useNoteDialogHost: () => host }
})
vi.mock("@/lib/storage/adapter", () => ({ kvGetJson: () => Promise.resolve(null), kvSetJson: () => Promise.resolve() }))

const { NotesSidebar } = await import("@/features/notes/components/notesSidebar")
const { useNotesSelectionStore } = await import("@/features/notes/store/useNotesSelectionStore")
const { queryClient } = await import("@/queries/client")
const { QueryClientProvider } = await import("@tanstack/react-query")
const { registerAllActions } = await import("@/lib/keymap/actions")

registerAllActions()

const ROW_HEIGHT = 52
const VIEWPORT_HEIGHT = 300

function note(name: string, overrides: Partial<Note> = {}): Note {
	return mockNote({ uuid: testUuid(name), title: name, ownerId: 1n, ...overrides })
}

function renderSidebar(): void {
	render(
		<QueryClientProvider client={queryClient}>
			<NotesSidebar />
		</QueryClientProvider>
	)
}

function link(name: string): HTMLElement {
	const element = document.querySelector<HTMLElement>(`a[href="/notes/${testUuid(name)}"]`)

	if (element === null) {
		throw new Error(`no row for ${name}`)
	}

	return element
}

async function click(name: string, init?: MouseEventInit): Promise<void> {
	await act(async () => {
		link(name).focus()
		fireEvent.click(link(name), init)
		await Promise.resolve()
	})
}

function press(target: Element, init: KeyboardEventInit): void {
	fireEvent.keyDown(target, init)
	fireEvent.keyUp(target, init)
}

function trashed(): string[] {
	return sdkApi.trashNote.mock.calls.map(([target]) => target.title ?? "")
}

function selected(): string[] {
	return useNotesSelectionStore.getState().selectedNotes.map(target => target.title ?? "")
}

beforeEach(() => {
	router.pathname = "/notes"
	linkRenders.clear()
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
		return this.dataset["index"] === undefined ? VIEWPORT_HEIGHT : ROW_HEIGHT
	})
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300)
	vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(VIEWPORT_HEIGHT)
})

afterEach(() => {
	cleanup()
})

describe("the notes trash keys' target", () => {
	const DELETE = { key: "Delete", code: "Delete" }
	const SHIFT_DELETE = { ...DELETE, shiftKey: true }

	beforeEach(() => {
		notesData.current = [note("aaa"), note("bbb"), note("ccc")]
	})

	it("is the focused row, not the note clicked before the arrow keys moved on", async () => {
		renderSidebar()
		await click("aaa")
		press(link("aaa"), { key: "ArrowDown", code: "ArrowDown" })
		expect(document.activeElement).toBe(link("bbb"))

		press(link("bbb"), DELETE)
		await waitFor(() => {
			expect(trashed()).toEqual(["bbb"])
		})
	})

	it("is the focused row for Shift+Delete too", async () => {
		notesData.current = [note("aaa", { trash: true }), note("bbb", { trash: true })]
		renderSidebar()
		await click("aaa")
		press(link("bbb"), SHIFT_DELETE)

		expect(openBulkDialog).not.toHaveBeenCalled()
		expect(openNoteDialog).toHaveBeenCalledExactlyOnceWith("delete", expect.objectContaining({ title: "bbb" }))
	})

	it("is the open note with no row focused", async () => {
		renderSidebar()
		await click("aaa")
		press(document.body, DELETE)

		await waitFor(() => {
			expect(trashed()).toEqual(["aaa"])
		})
	})

	it("is a one-note selection that wears the ring, whichever row has the focus", async () => {
		renderSidebar()
		await click("aaa")
		await click("bbb", { ctrlKey: true })
		await click("aaa", { ctrlKey: true })
		expect(selected()).toEqual(["bbb"])

		press(link("aaa"), DELETE)
		await waitFor(() => {
			expect(trashed()).toEqual(["bbb"])
		})
	})

	it("is a multi-selection, whichever row has the focus", async () => {
		renderSidebar()
		await click("aaa")
		await click("bbb", { ctrlKey: true })
		press(link("ccc"), DELETE)

		await waitFor(() => {
			expect(trashed().sort()).toEqual(["aaa", "bbb"])
		})
	})

	it("is the note New note opened, not the one clicked before it", async () => {
		renderSidebar()
		await click("aaa")
		sdkApi.createNote.mockResolvedValueOnce(note("bbb"))
		fireEvent.click(screen.getByRole("button", { name: "New note" }))
		await waitFor(() => {
			expect(router.pathname).toBe(`/notes/${testUuid("bbb")}`)
		})
		expect(selected()).toEqual([])

		press(document.body, DELETE)
		await waitFor(() => {
			expect(trashed()).toEqual(["bbb"])
		})
	})

	it("keeps a multi-selection when another note opens without a click", async () => {
		renderSidebar()
		await click("aaa")
		await click("bbb", { ctrlKey: true })
		await act(() => router.go(testUuid("ccc")))

		expect(selected()).toEqual(["aaa", "bbb"])
	})
})

describe("the notes list's row renders", () => {
	beforeEach(() => {
		notesData.current = Array.from({ length: 60 }, (_, i) =>
			note(`n${String(i)}`, {
				editedTimestamp: BigInt(1_000_000 - i),
				tags:
					i % 2 === 0
						? [mockNoteTag({ uuid: testUuid("t1"), name: "one" }), mockNoteTag({ uuid: testUuid("t2"), name: "two" })]
						: []
			})
		)
	})

	it("does not render a row again when a range change keeps it mounted, tagged or not", () => {
		renderSidebar()

		const scroller = document.querySelector("ul")?.parentElement

		if (!scroller) {
			throw new Error("no scroller")
		}

		const before = new Map(linkRenders)

		expect(before.has(testUuid("n4"))).toBe(true)
		expect(before.has(testUuid("n5"))).toBe(true)
		expect(before.has(testUuid("n20"))).toBe(false)

		act(() => {
			scroller.scrollTop = ROW_HEIGHT * 6
			fireEvent.scroll(scroller)
		})

		expect(linkRenders.has(testUuid("n20"))).toBe(true)
		expect(linkRenders.get(testUuid("n4"))).toBe(before.get(testUuid("n4")))
		expect(linkRenders.get(testUuid("n5"))).toBe(before.get(testUuid("n5")))
	})
})
