// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type ReactNode } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { Note } from "@filen/sdk-rs"

// The editing session is what keeps the content query — and so the editor's remount key — frozen while
// the user types. Two halves are only assertable through a real render: the first keystroke OPENS the
// session (and cancels the fetch that `enabled: false` alone would leave running, which would otherwise
// land, advance dataUpdatedAt and remount the editor mid-word), and the unmount CLOSES it.

const { getNoteContent } = vi.hoisted(() => ({ getNoteContent: vi.fn<() => Promise<string | undefined>>() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getNoteContent } }))
// The outbox is a disk-backed loop; onChange only needs its enqueue to resolve.
const { enqueue } = vi.hoisted(() => ({
	enqueue: vi.fn<(note: Note, content: string, sessionBaseHash?: string | null) => Promise<boolean>>(() => Promise.resolve(true))
}))

vi.mock("@/features/notes/lib/sync", () => ({ sync: { enqueue, cancel: vi.fn() } }))

const { signOut, toastError } = vi.hoisted(() => ({ signOut: { held: false }, toastError: vi.fn() }))

vi.mock("sonner", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/signOutPending", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/signOutPending")>()),
	signOutWritesHeld: () => signOut.held
}))

// The app's singleton IS the client behind <QueryClientProvider> (routes/__root.tsx), so the hook's
// cancel and its own query must run against ONE client here too — the bare client below stands in for
// it, keeping the real singleton's OPFS persistence pipeline out of the test.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }))

import "@/lib/i18n"
import { queryClient } from "@/queries/client"
import { TAB_ID, useNotesInflightStore } from "@/features/notes/store/useNotesInflight"
import { noteContentQueryKey } from "@/features/notes/queries/noteContent"
import { useNoteEditor } from "@/features/notes/hooks/useNoteEditor"
import { MAX_NOTE_SIZE } from "@/features/notes/hooks/useNoteEditor.logic"
import { endDropHolds, startDropHolds } from "@/features/notes/lib/dropHolds"
import { heldNotes, holdNoteForRemoteEdit, releaseAllNoteHolds, releaseNoteHold } from "@/features/notes/lib/remoteEditHolds"
import {
	forgetTabEditors,
	tabEditorBaseHash,
	tabEditorBuffer,
	tabEditorDirty,
	tabEditorLanded,
	tabNoteContent
} from "@/features/notes/lib/tabEditors"
import { hashNoteContent } from "@filen/shared"

const NOTE: Note = {
	uuid: "22222222-2222-2222-2222-222222222222",
	ownerId: 1n,
	trash: false,
	archive: false,
	favorite: false,
	pinned: false,
	tags: [],
	type: "text",
	participants: [],
	title: { Decrypted: "Recipe" },
	preview: { Decrypted: "" },
	editedTimestamp: 1_700_000_000_000n,
	createdTimestamp: 1_700_000_000_000n
} as unknown as Note

function wrapper({ children }: { children: ReactNode }) {
	return createElement(QueryClientProvider, { client: queryClient, children })
}

// A content read that never settles, so the mount refetch (refetchOnMount: "always") is STILL RUNNING
// when the first keystroke lands — exactly the state the cancel on the session's opening edge exists for,
// and the one `enabled: false` alone cannot end.
function neverSettles(): Promise<string> {
	return new Promise<string>(() => undefined)
}

beforeEach(() => {
	vi.clearAllMocks()
	getNoteContent.mockReturnValue(neverSettles())
	useNotesInflightStore.setState({ inflightContent: {}, editingSessions: {}, outboxHydrated: true })
})

describe("useNoteEditor — editing session lifecycle", () => {
	it("opens the session on the first change and cancels the in-flight content read on that edge", () => {
		const { result, unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })
		const query = queryClient.getQueryCache().find({ queryKey: noteContentQueryKey(NOTE.uuid), exact: true })

		if (query === undefined) {
			throw new Error("content query not mounted")
		}

		expect(query.state.fetchStatus).toBe("fetching")

		const cancel = vi.spyOn(query, "cancel")

		act(() => {
			result.current.onChange("x")
		})

		expect(useNotesInflightStore.getState().editingSessions[NOTE.uuid]).toBe(true)
		expect(cancel).toHaveBeenCalledExactlyOnceWith({ revert: true })
		expect(query.state.fetchStatus).toBe("idle")

		// Every later keystroke is inside the same session: no second cancel, no store churn.
		act(() => {
			result.current.onChange("xy")
		})

		expect(cancel).toHaveBeenCalledTimes(1)

		unmount()
	})

	it("ends the session when the editor unmounts (switching notes, leaving the route)", () => {
		const { result, unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

		act(() => {
			result.current.onChange("x")
		})

		expect(useNotesInflightStore.getState().editingSessions[NOTE.uuid]).toBe(true)

		unmount()

		expect(useNotesInflightStore.getState().editingSessions[NOTE.uuid]).toBeUndefined()
	})
})

describe("useNoteEditor — an edit that could not be saved to this device", () => {
	it.each([
		{ held: false, toasts: 1 },
		{ held: true, toasts: 0 }
	])("is told unless another tab is signing out ($held)", async ({ held, toasts }) => {
		signOut.held = held
		enqueue.mockResolvedValueOnce(false)

		const { result, unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

		await act(async () => {
			result.current.onChange("x")
			await Promise.resolve()
		})
		signOut.held = false

		expect(enqueue).toHaveBeenCalledOnce()
		expect(toastError).toHaveBeenCalledTimes(toasts)
		unmount()
	})
})

// This tab's editor, told apart from other tabs' edits in the shared outbox (tabEditors.ts).
describe("useNoteEditor — what this tab's editor shows", () => {
	beforeEach(() => {
		forgetTabEditors()
		queryClient.clear()
	})

	it("records its seed once shown, its typing, and forgets it on unmount", async () => {
		getNoteContent.mockResolvedValue("seed")

		const { result, unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

		await waitFor(() => {
			expect(result.current.status).toBe("ready")
		})

		expect(tabEditorBuffer(NOTE.uuid)).toBe("seed")
		expect(tabEditorDirty(NOTE.uuid)).toBe(false)

		act(() => {
			result.current.onChange("seed, typed")
		})

		expect(tabEditorDirty(NOTE.uuid)).toBe(true)

		unmount()

		expect(tabEditorBuffer(NOTE.uuid)).toBeUndefined()
	})

	it("bases a new session on this tab's own pushed text, which a follower's cache may not hold yet", async () => {
		getNoteContent.mockResolvedValue("seed")

		const { result, unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

		await waitFor(() => {
			expect(result.current.status).toBe("ready")
		})

		act(() => {
			result.current.onChange("mine")
		})

		tabEditorLanded(NOTE.uuid, hashNoteContent("mine"), 1, undefined)

		act(() => {
			result.current.onChange("mine, more")
		})

		expect(enqueue).toHaveBeenLastCalledWith(NOTE, "mine, more", hashNoteContent("mine"))

		unmount()
	})
})

describe("useNoteEditor — which queued entries it shows", () => {
	beforeEach(() => {
		forgetTabEditors()
		queryClient.clear()
	})

	it("loads and shows the note, not another live tab's queued draft", async () => {
		getNoteContent.mockResolvedValue("cloud")
		useNotesInflightStore.setState({
			inflightContent: { [NOTE.uuid]: [{ timestamp: 1, content: "another tab's draft", note: NOTE, origin: "tab-T2" }] }
		})

		const { result, unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

		await waitFor(() => {
			expect(result.current.status).toBe("ready")
		})

		expect(result.current.seed).toBe("cloud")
		unmount()
	})

	it("shows its own queued typing, and an orphan draft", () => {
		for (const origin of [TAB_ID, undefined]) {
			useNotesInflightStore.setState({
				inflightContent: {
					[NOTE.uuid]: [
						origin === undefined
							? { timestamp: 1, content: "draft", note: NOTE, origin: "closed", orphan: true }
							: { timestamp: 1, content: "draft", note: NOTE, origin }
					]
				}
			})

			const { result, unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

			expect(result.current.status).toBe("ready")
			expect(result.current.seed).toBe("draft")
			unmount()
		}
	})
})

const OVER_CAP = "x".repeat(MAX_NOTE_SIZE + 1)

// The cache write of a history restore, a "Load theirs" or a version taken from elsewhere.
function reseed(content: string): void {
	act(() => {
		queryClient.setQueryData(noteContentQueryKey(NOTE.uuid), content, { updatedAt: Date.now() + 1000 })
	})
}

describe("useNoteEditor — text over the size cap", () => {
	beforeEach(() => {
		forgetTabEditors()
		queryClient.clear()
	})

	async function shownNote() {
		getNoteContent.mockResolvedValue("seed")

		const rendered = renderHook(({ note }: { note: Note }) => useNoteEditor(note, 1n), { wrapper, initialProps: { note: NOTE } })

		await waitFor(() => {
			expect(rendered.result.current.status).toBe("ready")
		})

		return rendered
	}

	it("counts as unsaved typing, queues nothing, and stays what the note's own readers see", async () => {
		const { result, unmount } = await shownNote()

		act(() => {
			result.current.onChange(OVER_CAP)
		})

		expect(result.current.sizeReached).toBe(true)
		expect(tabEditorDirty(NOTE.uuid)).toBe(true)
		expect(tabNoteContent(NOTE.uuid)).toBe(OVER_CAP)
		expect(enqueue).not.toHaveBeenCalled()

		act(() => {
			result.current.onChange("short")
		})

		expect(result.current.sizeReached).toBe(false)
		expect(enqueue).toHaveBeenCalledExactlyOnceWith(NOTE, "short", hashNoteContent("seed"))
		unmount()
	})

	it("is what an editor mounted afresh under the same key shows (a note retyped elsewhere)", async () => {
		const { result, unmount } = await shownNote()
		const key = result.current.remountKey

		act(() => {
			result.current.onChange(OVER_CAP)
		})

		expect(result.current.remountKey).toBe(key)
		expect(result.current.seed).toBe(OVER_CAP)
		unmount()
	})

	it("the notice goes with the text once another version replaces it", async () => {
		const { result, unmount } = await shownNote()

		act(() => {
			result.current.onChange(OVER_CAP)
		})
		reseed("restored")

		await waitFor(() => {
			expect(result.current.seed).toBe("restored")
		})
		expect(result.current.sizeReached).toBe(false)
		unmount()
	})
})

describe("useNoteEditor — a content read that lands under a shown editor", () => {
	beforeEach(() => {
		forgetTabEditors()
		queryClient.clear()
	})

	// A body restored from disk, shown while the mount's read runs.
	function shownFromCache(): { read: PromiseWithResolvers<string>; rendered: ReturnType<typeof render> } {
		const read = Promise.withResolvers<string>()

		getNoteContent.mockReturnValue(read.promise)
		queryClient.setQueryData(noteContentQueryKey(NOTE.uuid), "cached", { updatedAt: 1 })

		const rendered = render()

		expect(rendered.result.current.status).toBe("ready")

		return { read, rendered }
	}

	function render() {
		return renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })
	}

	async function land(read: PromiseWithResolvers<string>, content: string): Promise<void> {
		read.resolve(content)
		await waitFor(() => {
			expect(queryClient.getQueryState(noteContentQueryKey(NOTE.uuid))?.dataUpdatedAt).toBeGreaterThan(1)
			expect(queryClient.getQueryState(noteContentQueryKey(NOTE.uuid))?.fetchStatus).toBe("idle")
		})
		await act(() => Promise.resolve())
	}

	it("leaves it mounted when the text is the same, then and while typing on", async () => {
		const { read, rendered } = shownFromCache()
		const { result, unmount } = rendered
		const key = result.current.remountKey

		await land(read, "cached")

		expect(result.current.remountKey).toBe(key)

		act(() => {
			result.current.onChange("cached, typed")
		})

		expect(result.current.remountKey).toBe(key)
		expect(enqueue).toHaveBeenLastCalledWith(NOTE, "cached, typed", hashNoteContent("cached"))
		unmount()
	})

	it("seeds it again when the text differs", async () => {
		const { read, rendered } = shownFromCache()
		const { result, unmount } = rendered
		const key = result.current.remountKey

		await land(read, "changed elsewhere")

		expect(result.current.remountKey).not.toBe(key)
		expect(result.current.seed).toBe("changed elsewhere")
		unmount()
	})

	it("seeds it again when the text it was seeded with is restored over later typing", async () => {
		const { read, rendered } = shownFromCache()
		const { result, unmount } = rendered

		await land(read, "cached")

		for (const typed of ["cached, typed", OVER_CAP]) {
			const key = result.current.remountKey

			act(() => {
				result.current.onChange(typed)
			})
			reseed("cached")

			await waitFor(() => {
				expect(result.current.remountKey).not.toBe(key)
			})
		}

		unmount()
	})

	it("a draft no longer queued that the read finds in the cloud becomes what new typing builds on", () => {
		queryClient.setQueryData(noteContentQueryKey(NOTE.uuid), "old", { updatedAt: 1 })
		useNotesInflightStore.setState({
			inflightContent: {
				[NOTE.uuid]: [
					{ timestamp: 1, content: "draft", note: NOTE, origin: "closed", orphan: true, baseContentHash: hashNoteContent("old") }
				]
			}
		})

		const read = Promise.withResolvers<string>()

		getNoteContent.mockReturnValue(read.promise)

		const { result, unmount } = render()
		const key = result.current.remountKey

		expect(result.current.seed).toBe("draft")
		expect(tabEditorBaseHash(NOTE.uuid)).toBe(hashNoteContent("old"))

		// Dropped from the queue as already in the cloud (the outbox's reconcile), then read.
		act(() => {
			queryClient.setQueryData(noteContentQueryKey(NOTE.uuid), "draft", { updatedAt: 2 })
			useNotesInflightStore.setState({ inflightContent: {} })
		})

		expect(result.current.remountKey).toBe(key)

		act(() => {
			result.current.onChange("draft, typed")
		})

		expect(enqueue).toHaveBeenLastCalledWith(NOTE, "draft, typed", hashNoteContent("draft"))
		unmount()
	})
})

describe("useNoteEditor — a hold on the note's pushes", () => {
	beforeEach(() => {
		forgetTabEditors()
		queryClient.clear()
		// jsdom has no Web Locks; this tab's own holds are listed without them.
		Object.defineProperty(navigator, "locks", {
			configurable: true,
			value: { request: () => Promise.resolve(), query: () => Promise.resolve({ held: [], pending: [] }) }
		})
		releaseAllNoteHolds()
	})

	async function held(): Promise<boolean> {
		return (await heldNotes()).has(NOTE.uuid)
	}

	it("a socket drop's covers an editor shown during it, goes with that editor, and comes back with it", async () => {
		getNoteContent.mockResolvedValue("seed")
		startDropHolds()

		expect(await held()).toBe(false)

		for (let i = 0; i < 2; i++) {
			const { unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

			await waitFor(async () => {
				expect(await held()).toBe(true)
			})
			unmount()

			expect(await held()).toBe(false)
		}

		const { unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

		await waitFor(async () => {
			expect(await held()).toBe(true)
		})
		endDropHolds()

		expect(await held()).toBe(false)
		unmount()
	})

	it("an open question's outlives the drop's", async () => {
		getNoteContent.mockResolvedValue("seed")
		startDropHolds()

		const { unmount } = renderHook(() => useNoteEditor(NOTE, 1n), { wrapper })

		await waitFor(async () => {
			expect(await held()).toBe(true)
		})
		holdNoteForRemoteEdit(NOTE.uuid)
		endDropHolds()
		unmount()

		expect(await held()).toBe(true)

		releaseNoteHold(NOTE.uuid)

		expect(await held()).toBe(false)
	})
})
