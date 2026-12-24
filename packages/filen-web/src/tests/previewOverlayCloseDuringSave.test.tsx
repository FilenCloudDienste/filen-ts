// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useEffect } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { DriveItem } from "@/features/drive/lib/item"

// A close (Escape) asked for while a save is in flight waits for it: it runs once the save settled with nothing left
// unsaved, and never after a failed save, whose edits stay on screen.

const harness = vi.hoisted(() => ({
	saves: 0,
	dirtyAfter: true,
	fail: false,
	edited: false,
	finishUpload: [] as (() => void)[],
	actions: new Map<string, (event: KeyboardEvent) => void>(),
	setDirty: (_dirty: boolean): void => undefined,
	replace: undefined as ((make: (open: (item: DriveItem) => void, settled: () => void) => void) => void) | undefined,
	toasts: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: harness.toasts }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({
	useAction: (id: string, handler: (event: KeyboardEvent) => void) => {
		harness.actions.set(id, handler)

		return () => undefined
	},
	IN_EDITORS: {},
	IN_EDITORS_AND_FIELDS: {}
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/drive/hooks/useNameFieldCheck", () => ({
	useNameFieldCheck: () => ({ error: null, warning: null, blocked: () => false })
}))
vi.mock("@/features/preview/lib/previewCache", async () => ({
	...(await vi.importActual<typeof import("@/features/preview/lib/previewCache")>("@/features/preview/lib/previewCache")),
	loadPreviewBytes: () => Promise.resolve()
}))
vi.mock("@/features/drive/lib/previewSave.logic", async () => {
	const actual = await vi.importActual<typeof import("@/features/drive/lib/previewSave.logic")>("@/features/drive/lib/previewSave.logic")

	return {
		...actual,
		// Each upload ends when the test says so, making the file the deck had.
		runPreviewSave: (_deps: unknown, request: { item: unknown }) =>
			new Promise(resolve => {
				harness.finishUpload.push(() => {
					resolve(
						harness.fail
							? { status: "error", dto: { species: "sdk", kind: "Reqwest", label: "", message: "offline" } }
							: { status: "success", item: request.item }
					)
				})
			})
	}
})
vi.mock("@/features/presentation/components/presentationViewer", async () => {
	const { usePreviewReplace } = await vi.importActual<typeof import("@/features/preview/lib/previewReplace")>(
		"@/features/preview/lib/previewReplace"
	)

	function PresentationViewer({ editing }: { editing?: { saveRef: { current: unknown }; onDirtyChange: (dirty: boolean) => void } }) {
		harness.replace = usePreviewReplace()

		useEffect(() => {
			if (editing === undefined) return

			harness.setDirty = editing.onDirtyChange
			editing.saveRef.current = () => {
				harness.saves++

				return Promise.resolve({
					kind: "port",
					port: { close: () => undefined },
					announced: Promise.resolve(true),
					result: Promise.resolve({ kind: "written", revision: harness.saves, bytes: 1, notices: [] }),
					commit: () => {
						// The session tells the page whether edits made during the save leave it dirty.
						editing.onDirtyChange(harness.dirtyAfter)

						return Promise.resolve({ dirty: harness.dirtyAfter })
					}
				})
			}
			// Edited once (the effect runs again on every render the overlay passes a new `editing`).
			if (!harness.edited) {
				harness.edited = true
				editing.onDirtyChange(true)
			}
		}, [editing])

		return null
	}

	return { PresentationViewer }
})

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { narrowItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { withCode } from "@/tests/support/keys"

registerAllActions()

function deck() {
	return narrowItem({
		uuid: "11111111-1111-1111-1111-111111111111",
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
				name: "deck.pptx",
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
	harness.saves = 0
	harness.dirtyAfter = true
	harness.fail = false
	harness.edited = false
	harness.finishUpload = []
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

afterEach(() => {
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

function shown(): () => void {
	const onClose = vi.fn()

	render(
		createElement(PreviewOverlay, {
			variant: "drive" as const,
			items: [deck()],
			index: 0,
			onStep: vi.fn(),
			onClose,
			onItemRemoved: vi.fn()
		})
	)

	return onClose
}

async function started(): Promise<void> {
	const save = await screen.findByRole("button", { name: "Save" })

	await act(async () => {
		fireEvent.click(save)
		await Promise.resolve()
	})
	await waitFor(() => {
		expect(harness.finishUpload).toHaveLength(1)
	})
}

function pressEscape(): void {
	fireEvent.keyDown(document.activeElement ?? document.body, withCode({ key: "Escape" }))
}

async function settle(): Promise<void> {
	await act(async () => {
		harness.finishUpload.shift()?.()
		await new Promise(resolve => setTimeout(resolve, 20))
	})
}

describe("PreviewOverlay — a close during a save", () => {
	it("closes once the save settled with nothing unsaved", async () => {
		harness.dirtyAfter = false
		const onClose = shown()
		await started()

		pressEscape()
		expect(onClose).not.toHaveBeenCalled()

		await settle()

		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("stays open when the save failed, its edits kept", async () => {
		harness.fail = true
		const onClose = shown()
		await started()

		pressEscape()
		await settle()

		expect(onClose).not.toHaveBeenCalled()
		expect(harness.toasts.error).toHaveBeenCalled()
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)
	})

	it("stays open when edits made during the save are still unsaved", async () => {
		const onClose = shown()
		await started()

		pressEscape()
		await settle()

		expect(onClose).not.toHaveBeenCalled()
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("asks nothing for a new file ready meanwhile, and opens it neither", async () => {
		harness.edited = true
		harness.dirtyAfter = false
		const onClose = shown()
		await screen.findByRole("button", { name: "More actions" })

		let ready: ((item: DriveItem) => void) | undefined

		act(() => {
			harness.replace?.(open => {
				ready = open
			})
		})
		act(() => {
			harness.setDirty(true)
		})
		await started()
		pressEscape()
		act(() => {
			ready?.(deck())
		})
		await act(() => Promise.resolve())

		expect(ready).toBeDefined()
		expect(screen.queryByRole("alertdialog")).toBeNull()

		await settle()

		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("closes at once without a save in flight", async () => {
		harness.edited = true
		const onClose = shown()
		await screen.findByRole("button", { name: "More actions" })

		pressEscape()

		expect(onClose).toHaveBeenCalledTimes(1)
	})
})
