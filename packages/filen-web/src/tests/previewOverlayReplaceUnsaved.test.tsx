// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useEffect } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { UuidStr } from "@filen/sdk-rs"
import type { DriveItem } from "@/features/drive/lib/item"

// A file made to open in the slot of one with unsaved edits (File ▸ New presentation) goes through the overlay's
// unsaved-changes prompt first: Cancel keeps the edited deck on screen and makes nothing, Discard makes and opens it.
// One that takes a while to make is asked about again when it is ready.

const harness = vi.hoisted(() => ({
	shown: [] as string[],
	next: undefined as DriveItem | undefined,
	made: 0,
	edited: true,
	onDirtyChange: undefined as ((dirty: boolean) => void) | undefined,
	replace: undefined as ((make: (open: (item: DriveItem) => void, settled: () => void) => void) => void) | undefined
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(), IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
// The rename dialog's checks, never answered here.
vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { listDirectory: () => new Promise(() => undefined), itemNameErrors: () => new Promise(() => undefined) }
}))
vi.mock("@/features/preview/lib/previewCache", async () => ({
	...(await vi.importActual<typeof import("@/features/preview/lib/previewCache")>("@/features/preview/lib/previewCache")),
	loadPreviewBytes: () => Promise.resolve()
}))
vi.mock("@/features/presentation/components/presentationViewer", async () => {
	const { usePreviewReplace } = await vi.importActual<typeof import("@/features/preview/lib/previewReplace")>(
		"@/features/preview/lib/previewReplace"
	)

	return {
		PresentationViewer: ({
			item,
			editing
		}: {
			item: { data: { uuid: string } }
			editing?: { onDirtyChange: (dirty: boolean) => void }
		}) => {
			const replace = usePreviewReplace()

			harness.replace = replace
			const onDirtyChange = editing?.onDirtyChange

			harness.onDirtyChange = onDirtyChange

			useEffect(() => {
				harness.shown.push(item.data.uuid)

				if (harness.edited && item.data.uuid === DECK_UUID) onDirtyChange?.(true)
			}, [item, onDirtyChange])

			return null
		}
	}
})

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { narrowItem } from "@/features/drive/lib/item"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"

registerAllActions()

const DECK_UUID = "11111111-1111-1111-1111-111111111111"
const OTHER_UUID = "44444444-4444-4444-4444-444444444444"
const NEW_UUID = "33333333-3333-3333-3333-333333333333"

function deck(uuid: string, name: string): DriveItem {
	return narrowItem({
		uuid: uuid as UuidStr,
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: {
			type: "decoded",
			data: {
				name,
				mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
				modified: 1_700_000_000_000n,
				size: 1_024n,
				key: "key",
				version: 2
			}
		}
	})
}

beforeEach(() => {
	harness.shown = []
	harness.made = 0
	onStep.mockClear()
	harness.edited = true
	harness.onDirtyChange = undefined
	harness.replace = undefined
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

afterEach(() => {
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

const onStep = vi.fn()

function overlay(index = 0) {
	return createElement(PreviewOverlay, {
		variant: "drive" as const,
		items: [deck(DECK_UUID, "deck.pptx"), deck(OTHER_UUID, "other.pptx")],
		index,
		onStep,
		onClose: vi.fn(),
		onItemRemoved: vi.fn()
	})
}

async function mountDirty(): Promise<ReturnType<typeof render>> {
	const view = render(overlay(), { wrapper: queryClientWrapper(createTestQueryClient()) })

	await vi.waitFor(() => {
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
	})

	return view
}

function replaceWithNew(): void {
	const replace = harness.replace

	if (replace === undefined) throw new Error("no replace in the overlay")

	act(() => {
		replace(open => {
			harness.made++
			open(deck(NEW_UUID, "Untitled presentation.pptx"))
		})
	})
}

describe("PreviewOverlay — a new file in the slot of an edited one", () => {
	it("asks first, and Cancel keeps the edited file on screen with its edits", async () => {
		await mountDirty()
		replaceWithNew()

		const prompt = await screen.findByRole("alertdialog", { name: "Unsaved changes" })

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

		await vi.waitFor(() => {
			expect(prompt.isConnected).toBe(false)
		})
		expect(harness.made).toBe(0)
		expect(harness.shown).not.toContain(NEW_UUID)
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
	})

	it("makes and opens the new file once the edits are discarded", async () => {
		await mountDirty()
		replaceWithNew()
		await screen.findByRole("alertdialog", { name: "Unsaved changes" })
		expect(harness.made).toBe(0)

		fireEvent.click(screen.getByRole("button", { name: "Discard" }))

		await vi.waitFor(() => {
			expect(harness.shown.at(-1)).toBe(NEW_UUID)
		})
	})
})

describe("PreviewOverlay — a new file ready only after a while", () => {
	// Starts the replacement; the returned call ends it, with the made file opened, or none when it `failed`.
	function startSlowReplace(): (failed?: boolean) => void {
		const replace = harness.replace
		let ready: ((item: DriveItem) => void) | undefined
		let ended: (() => void) | undefined

		if (replace === undefined) throw new Error("no replace in the overlay")

		act(() => {
			replace((open, settled) => {
				harness.made++
				ready = open
				ended = settled
			})
		})

		return failed => {
			act(() => {
				if (failed !== true) ready?.(deck(NEW_UUID, "Untitled presentation.pptx"))

				ended?.()
			})
		}
	}

	async function mountClean(): Promise<ReturnType<typeof render>> {
		harness.edited = false

		const view = render(overlay())

		await vi.waitFor(() => {
			expect(harness.shown).toContain(DECK_UUID)
		})

		return view
	}

	function edit(dirty = true): void {
		act(() => {
			harness.onDirtyChange?.(dirty)
		})
	}

	async function discard(): Promise<void> {
		await screen.findByRole("alertdialog", { name: "Unsaved changes" })
		fireEvent.click(screen.getByRole("button", { name: "Discard" }))
		await vi.waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
	}

	it("opens at once over a file still without edits", async () => {
		await mountClean()

		startSlowReplace()()

		expect(harness.shown.at(-1)).toBe(NEW_UUID)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("asks about edits made meanwhile, and opens once they are discarded", async () => {
		await mountClean()

		const open = startSlowReplace()

		edit()
		open()
		await screen.findByRole("alertdialog", { name: "Unsaved changes" })

		expect(harness.shown).not.toContain(NEW_UUID)
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)

		fireEvent.click(screen.getByRole("button", { name: "Discard" }))

		await vi.waitFor(() => {
			expect(harness.shown.at(-1)).toBe(NEW_UUID)
		})
		expect(harness.made).toBe(1)
	})

	it("does not ask again about edits discarded to make it, only about new ones", async () => {
		await mountDirty()

		const open = startSlowReplace()

		await discard()
		expect(harness.shown).not.toContain(NEW_UUID)
		open()

		expect(harness.shown.at(-1)).toBe(NEW_UUID)
		expect(screen.queryByRole("alertdialog")).toBeNull()

		cleanup()
		harness.shown = []
		await mountDirty()

		const openAgain = startSlowReplace()

		await discard()
		edit()
		openAgain()

		expect(await screen.findByRole("alertdialog", { name: "Unsaved changes" })).toBeDefined()
		expect(harness.shown).not.toContain(NEW_UUID)
	})

	it("guards the discarded edits again when no file was made, unless they are gone by then", async () => {
		await mountDirty()

		const fail = startSlowReplace()

		await discard()
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
		fail(true)

		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
		expect(screen.queryByRole("alertdialog")).toBeNull()

		const failAgain = startSlowReplace()

		await discard()
		edit(false)
		failAgain(true)

		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
	})

	it("guards the discarded edits again when the file is ready under another dialog", async () => {
		await mountDirty()

		const open = startSlowReplace()

		await discard()
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "F2", code: "F2" })
		await screen.findByRole("textbox")
		open()

		expect(harness.shown).not.toContain(NEW_UUID)
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
	})

	it("leaves the file stepped to since unguarded when no file was made", async () => {
		const { rerender } = await mountDirty()

		const fail = startSlowReplace()

		await discard()
		rerender(overlay(1))
		await vi.waitFor(() => {
			expect(harness.shown.at(-1)).toBe(OTHER_UUID)
		})
		fail(true)

		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(false)
	})

	it("leaves a step already being asked about as it is", async () => {
		await mountClean()

		const open = startSlowReplace()

		edit()
		fireEvent.click(screen.getByRole("button", { name: "Next file" }))
		await screen.findByRole("alertdialog", { name: "Unsaved changes" })
		open()
		fireEvent.click(screen.getByRole("button", { name: "Discard" }))
		await vi.waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})

		expect(onStep.mock.calls).toEqual([[1]])
		expect(harness.shown).not.toContain(NEW_UUID)
	})

	it("stays closed once the file it was made beside left the screen, stepped back to or not", async () => {
		const { rerender } = await mountClean()
		const open = startSlowReplace()

		rerender(overlay(1))
		await vi.waitFor(() => {
			expect(harness.shown.at(-1)).toBe(OTHER_UUID)
		})
		edit()
		open()

		expect(harness.shown.at(-1)).toBe(OTHER_UUID)
		expect(screen.queryByRole("alertdialog")).toBeNull()

		rerender(overlay(0))
		await vi.waitFor(() => {
			expect(harness.shown.at(-1)).toBe(DECK_UUID)
		})
		open()

		expect(harness.shown).not.toContain(NEW_UUID)
	})
})
